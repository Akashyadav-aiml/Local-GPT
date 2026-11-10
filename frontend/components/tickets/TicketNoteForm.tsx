"use client";

// The ticket drawer's note composer. Type @ to pick a teammate from every
// enabled portal login (the same picker as a chat's Internal Notes); each one
// still named in the text when the note is saved is sent as a mention, and the
// backend alerts them with `ticket:mention` (ticketing/routes.js).

import { useCallback, useMemo, useRef, useState } from "react";

import { useAuth } from "@/components/AuthGate";
import MentionDropdown, { mentionOptionId } from "@/components/mentions/MentionDropdown";
import { useMentionableUsers, type MentionCandidate } from "@/lib/hooks/useMentionableUsers";
import { applyMention, getActiveMentionQuery, reconcileMentions, type MentionUser } from "@/lib/mentions";

const LISTBOX = "ticket-note-mentions";
const NAV_KEYS = ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"];

export function TicketNoteForm({
  max,
  busy,
  buttonClassName,
  onSubmit,
}: {
  max: number;
  busy: boolean;
  buttonClassName: string;
  /** Saves the note; true when it was saved (the form then clears). */
  onSubmit: (body: string, mentions: { userId: number }[]) => Promise<boolean>;
}) {
  const { user } = useAuth();
  const [note, setNote] = useState("");
  const taRef = useRef<HTMLTextAreaElement>(null);
  const { filter } = useMentionableUsers();
  // The `@query` right before the caret, and where it starts.
  const [token, setToken] = useState<{ query: string; start: number } | null>(null);
  const [active, setActive] = useState(0);
  // Teammates picked while writing; reconciled against the final text on save.
  const [picked, setPicked] = useState<MentionUser[]>([]);

  const candidates = useMemo<MentionCandidate[]>(
    () => (token ? filter(token.query, 11).filter((c) => c.userId !== user?.id).slice(0, 10) : []),
    [token, filter, user?.id]
  );
  const open = candidates.length > 0;

  const syncToken = useCallback((el: HTMLTextAreaElement) => {
    setToken(getActiveMentionQuery(el.value, el.selectionStart ?? el.value.length));
    setActive(0);
  }, []);

  const pick = useCallback(
    (c: MentionCandidate) => {
      const el = taRef.current;
      if (!el || !token || c.userId == null) return;
      const { text, caret } = applyMention(
        el.value,
        { start: token.start, caret: el.selectionStart ?? el.value.length },
        { userId: c.userId, displayName: c.displayName }
      );
      setNote(text.slice(0, max));
      setPicked((cur) => (cur.some((m) => m.userId === c.userId) ? cur : [...cur, { userId: c.userId, displayName: c.displayName }]));
      setToken(null);
      // Back to the text, caret after the inserted name, once React has rendered it.
      requestAnimationFrame(() => {
        const node = taRef.current;
        if (!node) return;
        node.focus();
        const pos = Math.min(caret, node.value.length);
        node.setSelectionRange(pos, pos);
      });
    },
    [token, max]
  );

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (!open) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % candidates.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + candidates.length) % candidates.length);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      const c = candidates[active];
      if (c) pick(c);
    } else if (e.key === "Escape") {
      // Closes the list only; the drawer's window-level Escape skips a handled key.
      e.preventDefault();
      setToken(null);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const body = note.trim();
    if (!body) return;
    const mentions = reconcileMentions(body, picked).flatMap((m) => (m.userId != null ? [{ userId: m.userId }] : []));
    if (await onSubmit(body, mentions)) {
      setNote("");
      setPicked([]);
      setToken(null);
    }
  }

  return (
    <form onSubmit={submit} className="mt-3">
      <div className="relative">
        <textarea
          ref={taRef}
          value={note}
          onChange={(e) => {
            setNote(e.target.value.slice(0, max));
            syncToken(e.target);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => {
            // Caret moved without an edit; leave the open list's own keys alone.
            if (!(open && NAV_KEYS.includes(e.key))) syncToken(e.currentTarget);
          }}
          onClick={(e) => syncToken(e.currentTarget)}
          onBlur={() => setToken(null)}
          rows={3}
          maxLength={max}
          placeholder="Add an internal note… type @ to tag a teammate"
          aria-label="Internal note"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? LISTBOX : undefined}
          aria-activedescendant={open && candidates[active] ? mentionOptionId(LISTBOX, candidates[active].key) : undefined}
          className="w-full resize-y text-sm rounded-md bg-bg-base border border-border-subtle text-text-primary px-3 py-2 outline-none focus:border-text-accent placeholder:text-text-disabled"
        />
        <MentionDropdown listboxId={LISTBOX} candidates={candidates} activeIndex={active} onSelect={pick} onHover={setActive} />
      </div>
      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="text-xs tabular-nums text-text-tertiary">
          {note.length}/{max}
        </span>
        <button type="submit" disabled={busy || !note.trim()} className={buttonClassName}>
          Add note
        </button>
      </div>
    </form>
  );
}
