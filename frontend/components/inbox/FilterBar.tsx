"use client";

/**
 * Tag filter strip for the shared inbox chat list: one chip per support tag,
 * multi-select, plus Clear. Hidden when no tags exist. (The All/Mine/
 * Unassigned and Status dropdowns were removed on request.)
 *
 * State is local; the parent (WhatsAppWidget) reads it via the callback
 * and applies the filter to the chat list (no extra REST call — chats
 * already carry their tags).
 */

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import clsx from "clsx";

import { getJSON } from "@/lib/api";
import type { ChatTag } from "@/lib/types";

export type InboxFilter = {
  tagIds: number[];
};

export const DEFAULT_INBOX_FILTER: InboxFilter = {
  tagIds: [],
};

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

  function toggleTag(id: number) {
    onChange({
      tagIds: value.tagIds.includes(id)
        ? value.tagIds.filter((x) => x !== id)
        : [...value.tagIds, id],
    });
  }

  if (tags.length === 0) return null;

  return (
    <div className="px-3 py-1.5 bg-wa-panel border-b border-wa-divider flex items-center gap-1.5 flex-wrap text-[12px]">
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
      {value.tagIds.length > 0 && (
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
