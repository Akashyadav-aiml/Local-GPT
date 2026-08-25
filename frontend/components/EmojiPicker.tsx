"use client";

/**
 * WhatsApp-Web-style emoji picker.
 *
 * Replaces the `@emoji-mart/react` <Picker>, which rendered a fluid panel with
 * its own layout engine that could not be shaped into WhatsApp's fixed 8-column
 * grid, sticky category headers, or pinned search bar.
 *
 * It still sources its DATA from `@emoji-mart/data` (already a dependency), so
 * no emoji list is hard-coded and the keyword search stays as good as
 * emoji-mart's — only the rendering is ours.
 *
 * Positioning is the caller's job: this renders an absolutely-positioned panel
 * and expects a `position: relative` wrapper around the trigger button.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";

/** Shape of the slice of @emoji-mart/data we actually read. */
type EmojiMartData = {
  categories: { id: string; emojis: string[] }[];
  emojis: Record<
    string,
    { id: string; name: string; keywords?: string[]; skins: { native: string }[] }
  >;
};

type Entry = { id: string; native: string; name: string; keywords: string[] };
type Group = { id: string; label: string; items: Entry[] };

const CATEGORY_LABELS: Record<string, string> = {
  frequent: "Frequently used",
  people: "Smileys & people",
  nature: "Animals & nature",
  foods: "Food & drink",
  activity: "Activity",
  places: "Travel & places",
  objects: "Objects",
  symbols: "Symbols",
  flags: "Flags",
};

// Module-level cache — the data module is ~1MB parsed, so it loads once per
// session and every later open is instant.
let _data: EmojiMartData | null = null;

export default function EmojiPicker({
  onPick,
  onClose,
}: {
  /** Fires per click. The picker deliberately stays open (WhatsApp parity). */
  onPick: (emoji: string) => void;
  onClose: () => void;
}) {
  const [data, setData] = useState<EmojiMartData | null>(_data);
  const [query, setQuery] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    if (data) return;
    import("@emoji-mart/data")
      .then((m) => {
        const d = ((m as unknown as { default?: EmojiMartData }).default ||
          m) as EmojiMartData;
        if (!alive) return;
        _data = d;
        setData(d);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [data]);

  // Close on an outside mousedown (mousedown, not click, so it fires before the
  // textarea can steal focus) and on Escape.
  useEffect(() => {
    function onDown(e: MouseEvent) {
      const el = panelRef.current;
      if (!el) return;
      const target = e.target as Node | null;
      if (target && !el.contains(target)) onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        // Mark it consumed: the widget's window-level Esc handler treats an
        // unclaimed Escape as "go back", which would close the chat behind us.
        e.preventDefault();
        onClose();
      }
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const groups = useMemo<Group[]>(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    const out: Group[] = [];
    for (const cat of data.categories) {
      const items: Entry[] = [];
      for (const id of cat.emojis) {
        const e = data.emojis[id];
        const native = e?.skins?.[0]?.native;
        if (!e || !native) continue;
        const entry: Entry = {
          id,
          native,
          name: e.name || id,
          keywords: e.keywords || [],
        };
        if (q) {
          const hit =
            entry.id.includes(q) ||
            entry.name.toLowerCase().includes(q) ||
            entry.keywords.some((k) => k.includes(q));
          if (!hit) continue;
        }
        items.push(entry);
      }
      if (items.length) {
        out.push({
          id: cat.id,
          label: CATEGORY_LABELS[cat.id] || cat.id,
          items,
        });
      }
    }
    return out;
  }, [data, query]);

  const total = groups.reduce((n, g) => n + g.items.length, 0);

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="Emoji picker"
      // Fixed footprint, floated directly above the trigger. `bottom-full`
      // anchors it to the composer bar so it never pushes or overlaps the
      // message list; the list keeps its own scroll position untouched.
      className="absolute bottom-full left-0 mb-2 z-50 w-[350px] max-w-[calc(100vw-1.5rem)] h-[420px] max-h-[70vh] flex flex-col rounded-xl border border-wa-emoji-line bg-wa-emoji-panel shadow-2xl overflow-hidden"
    >
      {/* Search — pinned, outside the scroll container so it never scrolls. */}
      <div className="shrink-0 p-2.5 border-b border-wa-emoji-line">
        <div className="relative">
          <Search
            size={15}
            className="absolute left-2.5 top-1/2 -translate-y-1/2 text-wa-text-muted pointer-events-none"
          />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search emoji"
            aria-label="Search emoji"
            className="w-full rounded-lg bg-wa-emoji-line/60 border border-transparent focus:border-wa-text-muted/40 outline-none pl-8 pr-8 py-1.5 text-[13px] text-wa-text placeholder:text-wa-text-muted"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-wa-text-muted hover:text-wa-text"
              aria-label="Clear emoji search"
            >
              <X size={14} />
            </button>
          ) : null}
        </div>
      </div>

      {/* Scroll container. Category headers stick to ITS top, not the page's. */}
      <div className="flex-1 overflow-y-auto overscroll-contain">
        {!data ? (
          <div className="h-full flex items-center justify-center text-[12px] text-wa-text-muted">
            Loading emoji…
          </div>
        ) : total === 0 ? (
          <div className="h-full flex items-center justify-center px-6 text-center text-[12px] text-wa-text-muted">
            No emoji found for &ldquo;{query}&rdquo;.
          </div>
        ) : (
          groups.map((g) => (
            <div key={g.id}>
              <div className="sticky top-0 z-10 bg-wa-emoji-panel px-3 py-1.5 text-[12px] uppercase tracking-wide text-wa-text-muted">
                {g.label}
              </div>
              {/* 8-column grid, 4px gutters — a tight block with no loose
                  flex gaps and no extra space between rows. */}
              <div className="grid grid-cols-8 gap-1 px-2 pb-2">
                {g.items.map((e) => (
                  <button
                    key={`${g.id}-${e.id}`}
                    type="button"
                    title={e.name}
                    aria-label={e.name}
                    // onMouseDown + preventDefault keeps focus in the composer
                    // textarea, so the caret never moves and insert-at-cursor
                    // stays correct across repeated picks.
                    onMouseDown={(ev) => ev.preventDefault()}
                    onClick={() => onPick(e.native)}
                    className="h-8 w-8 leading-none flex items-center justify-center rounded-md text-[24px] hover:bg-wa-emoji-line transition-colors"
                  >
                    {e.native}
                  </button>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
