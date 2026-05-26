"use client";

/**
 * Filter bar for the shared inbox chat list (Phase 2A).
 *
 * Three independent filters:
 *   - Ownership: All / Mine / Unassigned
 *   - Status:    All / Open / In progress / Resolved / Closed
 *   - Tag:       multi-select chip strip
 *
 * State is local; the parent (WhatsAppWidget) reads it via the callback
 * and applies the filter to the chat list (no extra REST call — chats
 * already carry status + claimedByUserId + tags).
 */

import { useEffect, useState } from "react";
import { ChevronDown, X } from "lucide-react";
import clsx from "clsx";

import { getJSON } from "@/lib/api";
import type { ChatStatus, ChatTag } from "@/lib/types";

export type InboxFilter = {
  own: "all" | "mine" | "unassigned";
  status: "all" | ChatStatus;
  tagIds: number[];
};

export const DEFAULT_INBOX_FILTER: InboxFilter = {
  own: "all",
  status: "all",
  tagIds: [],
};

export function isDefaultFilter(f: InboxFilter): boolean {
  return f.own === "all" && f.status === "all" && f.tagIds.length === 0;
}

export default function FilterBar({
  value,
  onChange,
}: {
  value: InboxFilter;
  onChange: (next: InboxFilter) => void;
}) {
  const [tags, setTags] = useState<ChatTag[]>([]);

  useEffect(() => {
    getJSON<ChatTag[]>("/api/wa/company/support/tags")
      .then(setTags)
      .catch(() => setTags([]));
  }, []);

  function set<K extends keyof InboxFilter>(k: K, v: InboxFilter[K]) {
    onChange({ ...value, [k]: v });
  }

  function toggleTag(id: number) {
    set(
      "tagIds",
      value.tagIds.includes(id)
        ? value.tagIds.filter((x) => x !== id)
        : [...value.tagIds, id]
    );
  }

  const cleared = isDefaultFilter(value);

  return (
    <div className="px-3 py-1.5 bg-wa-panel border-b border-wa-divider flex items-center gap-1.5 flex-wrap text-[12px]">
      <Pill
        label={value.own === "all" ? "All" : value.own === "mine" ? "Mine" : "Unassigned"}
        active={value.own !== "all"}
        options={[
          { value: "all", label: "All chats" },
          { value: "mine", label: "Mine" },
          { value: "unassigned", label: "Unassigned" },
        ]}
        onSelect={(v) => set("own", v as InboxFilter["own"])}
      />
      <Pill
        label={value.status === "all" ? "Status" : value.status.replace("_", " ")}
        active={value.status !== "all"}
        options={[
          { value: "all", label: "All" },
          { value: "open", label: "Open" },
          { value: "in_progress", label: "In progress" },
          { value: "resolved", label: "Resolved" },
          { value: "closed", label: "Closed" },
        ]}
        onSelect={(v) => set("status", v as InboxFilter["status"])}
      />
      {tags.map((t) => {
        const active = value.tagIds.includes(t.id);
        return (
          <button
            key={t.id}
            type="button"
            onClick={() => toggleTag(t.id)}
            className={clsx(
              "px-2 py-0.5 rounded-full border font-medium",
              active
                ? "bg-text-accent text-bg-base border-text-accent"
                : "bg-bg-elevated text-text-tertiary border-border-subtle hover:text-text-primary"
            )}
          >
            {t.name}
          </button>
        );
      })}
      {!cleared && (
        <button
          type="button"
          onClick={() => onChange(DEFAULT_INBOX_FILTER)}
          className="ml-auto text-wa-text-muted hover:text-text-primary inline-flex items-center gap-1"
          title="Clear filters"
        >
          <X size={12} /> Clear
        </button>
      )}
    </div>
  );
}

function Pill({
  label,
  active,
  options,
  onSelect,
}: {
  label: string;
  active: boolean;
  options: { value: string; label: string }[];
  onSelect: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          "px-2 py-0.5 rounded-full border inline-flex items-center gap-1 font-medium",
          active
            ? "bg-text-accent text-bg-base border-text-accent"
            : "bg-bg-elevated text-text-tertiary border-border-subtle hover:text-text-primary"
        )}
      >
        {label} <ChevronDown size={11} />
      </button>
      {open && (
        <>
          <div
            className="fixed inset-0 z-30"
            onClick={() => setOpen(false)}
          />
          <ul
            role="menu"
            className="absolute z-40 mt-1 left-0 min-w-[160px] bg-bg-surface border border-border-subtle rounded-md shadow-lg py-1"
          >
            {options.map((o) => (
              <li key={o.value}>
                <button
                  type="button"
                  onClick={() => {
                    onSelect(o.value);
                    setOpen(false);
                  }}
                  className="w-full text-left px-3 py-1.5 text-[12.5px] text-text-primary hover:bg-bg-elevated"
                >
                  {o.label}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
