"use client";

/**
 * WhatsApp-side typing indicator — the CONTACT is typing, not a teammate.
 *
 * Sibling of `useTypingIndicator` (which tracks internal agents via
 * AGENT_TYPING). This one listens to `wa:typing`, fanned out by
 * `sessionManager._onPresenceUpdate` from Baileys' `presence.update`.
 *
 * Deliberately chat-list-wide rather than per-chat: the sidebar needs to show
 * "X is typing…" for conversations that are not open, so a single subscription
 * here feeds both surfaces and there is exactly one expiry timer.
 *
 * Every entry carries `until`; we sweep on a 1s tick so a lost "paused" packet,
 * a closed socket, or a backend restart clears the bubble on its own. Purely
 * ephemeral — nothing here is persisted.
 */

import { useEffect, useRef, useState } from "react";

import { useSocketEvent } from "@/lib/realtime";

const DECAY_TICK_MS = 1_000;

type WaTypingPayload = {
  sessionId?: string;
  chatId: string;
  participant?: string;
  state?: string;
  typing: boolean;
  recording?: boolean;
  until?: number;
  /** Display name resolved server-side (contacts / group_metadata chain). */
  name?: string | null;
};

export type WaTypingEntry = {
  /** Participant JID — often a `<digits>@lid` alias, NOT a phone number. */
  participant: string;
  /** Server-resolved display name; null when the chain found nothing. */
  name: string | null;
  /** True when recording a voice note rather than typing text. */
  recording: boolean;
  until: number;
};

/** Map of chatId → the participants currently typing in it. */
export type WaTypingMap = Record<string, WaTypingEntry[]>;

export function useWaTyping(): WaTypingMap {
  const [map, setMap] = useState<WaTypingMap>({});
  // Mirror in a ref so the socket handler never closes over stale state.
  const ref = useRef<WaTypingMap>({});

  useSocketEvent<WaTypingPayload>("wa:typing", (p) => {
    if (!p?.chatId) return;
    const participant = p.participant || p.chatId;
    const cur = ref.current[p.chatId] || [];
    const others = cur.filter((e) => e.participant !== participant);

    if (!p.typing) {
      // Stopped — drop this participant, and the chat key once it's empty so
      // consumers can treat "key present" as "someone is typing".
      const next = { ...ref.current };
      if (others.length) next[p.chatId] = others;
      else delete next[p.chatId];
      ref.current = next;
      setMap(next);
      return;
    }

    ref.current = {
      ...ref.current,
      [p.chatId]: [
        ...others,
        {
          participant,
          name: p.name || null,
          recording: !!p.recording,
          until: p.until || Date.now() + 12_000,
        },
      ],
    };
    setMap(ref.current);
  });

  // A message ARRIVING is the definitive "they stopped typing" signal, and it
  // beats waiting for WhatsApp's `paused` presence — that packet is easy to
  // miss (it is not resent, and a reconnect drops it), which left the bubble
  // and the sidebar stuck on "typing…" for the full TTL after the message had
  // already landed.
  //
  // Clearing the WHOLE chat rather than just the sender is deliberate: typing
  // entries are keyed by the presence participant JID, which is normally a
  // `<digits>@lid` alias, while an inbound message's `sender` is stored as the
  // phone JID. The two forms do not match, so a per-participant clear would
  // silently never fire. In a 1:1 chat this is exactly right; in a group a
  // second person still typing re-announces within a second or two, because
  // `composing` repeats for as long as they type.
  const clearChat = (m: { chatId?: string; fromMe?: boolean } | undefined) => {
    if (!m?.chatId || m.fromMe) return;
    if (!ref.current[m.chatId]) return;
    const next = { ...ref.current };
    delete next[m.chatId];
    ref.current = next;
    setMap(next);
  };
  useSocketEvent<{ chatId?: string; fromMe?: boolean }>("message", clearChat);
  useSocketEvent<{ chatId?: string; fromMe?: boolean }>("new_message", clearChat);

  // Expiry sweep. Only writes state when something actually lapsed, so an idle
  // inbox does not re-render once a second.
  useEffect(() => {
    const t = setInterval(() => {
      const now = Date.now();
      let changed = false;
      const next: WaTypingMap = {};
      for (const [chatId, entries] of Object.entries(ref.current)) {
        const alive = entries.filter((e) => e.until > now);
        if (alive.length !== entries.length) changed = true;
        if (alive.length) next[chatId] = alive;
      }
      if (changed) {
        ref.current = next;
        setMap(next);
      }
    }, DECAY_TICK_MS);
    return () => clearInterval(t);
  }, []);

  return map;
}
