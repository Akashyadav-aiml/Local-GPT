"use client";

// Autocomplete list for the Internal Notes @mention picker.
//
// Presentational only: the keyboard model (Up/Down/Enter/Tab/Esc) lives on the
// note textarea in CollabNotes, which drives `activeIndex`. This component
// renders the roster, reflects the active row for screen readers
// (role="listbox" + aria-activedescendant), and scrolls the active row into
// view. Anchored above its container (the established canned-reply pattern),
// which is responsive and avoids fragile textarea caret-pixel math.

import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import clsx from "clsx";

import Avatar from "../Avatar";
import { mediaUrl } from "../../lib/api";
import type { MentionCandidate } from "../../lib/hooks/useMentionableUsers";
import { MENTION_ALL_KEY } from "../../lib/hooks/useGroupParticipants";

export function mentionOptionId(listboxId: string, key: string) {
  return `${listboxId}-opt-${key}`;
}

export default function MentionDropdown({
  listboxId,
  candidates,
  activeIndex,
  onSelect,
  onHover,
}: {
  listboxId: string;
  candidates: MentionCandidate[];
  activeIndex: number;
  onSelect: (c: MentionCandidate) => void;
  onHover: (index: number) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);

  // Keep the active row visible as the user arrows through.
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(
      '[data-active="true"]'
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  return (
    <AnimatePresence>
      {candidates.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 4 }}
          transition={{ duration: 0.12 }}
          className="absolute z-40 bottom-full mb-1 left-0 right-0 bg-bg-surface border border-border-subtle rounded-lg shadow-lg overflow-hidden"
        >
          <ul
            ref={listRef}
            id={listboxId}
            role="listbox"
            aria-label="Mention a teammate"
            className="max-h-60 overflow-y-auto py-1"
          >
            {candidates.map((c, i) => {
              const active = i === activeIndex;
              return (
                <li
                  key={c.key}
                  id={mentionOptionId(listboxId, c.key)}
                  role="option"
                  aria-selected={active}
                  data-active={active ? "true" : undefined}
                  // onMouseDown (not onClick) so selection fires before the
                  // textarea blur — keeps the caret/composer state intact.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    onSelect(c);
                  }}
                  onMouseEnter={() => onHover(i)}
                  className={clsx(
                    "flex items-center gap-2 px-3 py-1.5 cursor-pointer",
                    active ? "bg-wa-hover" : "hover:bg-wa-hover"
                  )}
                >
                  <div className="relative shrink-0">
                    <Avatar
                      src={c.photoUrl ? mediaUrl(c.photoUrl) : null}
                      alt={c.displayName}
                      initials={c.key === MENTION_ALL_KEY ? "@" : c.displayName}
                      size={28}
                    />
                    {/* Presence dot only when known (portal users); WhatsApp
                        participants have no presence so no dot is shown. */}
                    {c.online !== undefined && (
                      <span
                        className={clsx(
                          "absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-bg-surface",
                          c.online ? "bg-status-online" : "bg-wa-text-muted"
                        )}
                        aria-hidden="true"
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium text-text-primary truncate">
                      {c.displayName}
                    </div>
                    {(c.subtitle || c.online) && (
                      <div className="text-[11px] text-wa-text-muted truncate">
                        {c.subtitle || ""}
                        {c.online ? (c.subtitle ? " · online" : "online") : ""}
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
