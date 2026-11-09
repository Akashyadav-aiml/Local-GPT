// Message pins (WhatsApp's own, shared with the chat) and stars (private to
// each portal user). Server side: backend/src/whatsapp/message-marks.js and the
// /pins, /pin, /stars, /star routes in company-routes.js.

import { useCallback, useEffect, useState } from "react";
import { deleteJSON, getJSON, postJSON, putJSON } from "@/lib/api";
import { useOnReconnect, useSocketEvent } from "@/lib/realtime";
import { prettifyMediaMarker, renderMentionedText } from "@/lib/sender";

type Mention = { digits: string; name: string | null; phone?: string | null };

/** The message fields both lists carry. */
export type MarkedMessage = {
  messageId: string;
  chatId: string;
  ts: number | null;
  type: string | null;
  text: string;
  preview: string;
  filename: string | null;
  fromMe: boolean;
  senderName: string | null;
  sender: string | null;
  deleted: boolean;
  mentions?: Mention[];
};

export type PinnedMessage = MarkedMessage & {
  /** False when the pinned message isn't stored here (older than our history). */
  found: boolean;
  pinnedAt: number;
  expiresAt: number | null;
  /** Portal user who pinned it from here, if any. */
  pinnedBy: string | null;
};

export type StarredMessage = MarkedMessage & {
  starredAt: number;
  chatName: string;
  chatIsGroup: boolean;
};

/** WhatsApp's pin lengths. */
export const PIN_DURATIONS = [
  { secs: 86_400, label: "24 hours" },
  { secs: 604_800, label: "7 days" },
  { secs: 2_592_000, label: "30 days" },
] as const;

const enc = encodeURIComponent;

export function pinMessage(chatId: string, messageId: string, durationSecs: number) {
  return postJSON<{ ok: boolean }>(`/api/wa/company/messages/${enc(chatId)}/${enc(messageId)}/pin`, {
    duration: durationSecs,
  });
}

export function unpinMessage(chatId: string, messageId: string) {
  return deleteJSON<{ ok: boolean }>(`/api/wa/company/messages/${enc(chatId)}/${enc(messageId)}/pin`);
}

export function setMessageStar(chatId: string, messageId: string, starred: boolean) {
  return putJSON<{ ok: boolean; starred: boolean }>(
    `/api/wa/company/messages/${enc(chatId)}/${enc(messageId)}/star`,
    { starred }
  );
}

export async function listStarred(chatId: string | null): Promise<StarredMessage[]> {
  const q = chatId ? `?chatId=${enc(chatId)}` : "";
  const r = await getJSON<{ items: StarredMessage[] }>(`/api/wa/company/stars${q}`);
  return r.items || [];
}

/** One-line text of a pinned or starred message, as the chat list shows it. */
export function markedMessageText(m: MarkedMessage, selfDigits?: string | null): string {
  if (m.deleted) return "This message was deleted";
  const body = m.type === "text" ? m.text : m.preview || m.text;
  const text = prettifyMediaMarker(renderMentionedText(body, m.mentions, selfDigits)).trim();
  if (text) return text;
  return m.filename || "Message";
}

/**
 * Pins in force for the open chat, newest first, plus the user's starred ids
 * in it. Both follow the server's socket events: `chat:pins` (anyone pinned or
 * unpinned, here or on WhatsApp) and `stars:changed` (this user, any tab).
 */
export function useMessageMarks(chatId: string) {
  const [pins, setPins] = useState<PinnedMessage[]>([]);
  const [starredIds, setStarredIds] = useState<Set<string>>(() => new Set());

  const loadPins = useCallback(() => {
    getJSON<{ pins: PinnedMessage[] }>(`/api/wa/company/chats/${enc(chatId)}/pins`)
      .then((r) => setPins(r.pins || []))
      .catch(() => {});
  }, [chatId]);

  const loadStars = useCallback(() => {
    getJSON<{ ids: string[] }>(`/api/wa/company/chats/${enc(chatId)}/stars`)
      .then((r) => setStarredIds(new Set(r.ids || [])))
      .catch(() => {});
  }, [chatId]);

  useEffect(() => {
    setPins([]);
    setStarredIds(new Set());
    loadPins();
    loadStars();
  }, [loadPins, loadStars]);

  // Events missed while the socket was down (a backend restart, a network
  // drop) would leave the banner stale: reload both.
  useOnReconnect(() => {
    loadPins();
    loadStars();
  }, [loadPins, loadStars]);

  // A pin runs out on its own: drop it from the banner at its end time.
  useEffect(() => {
    const next = pins.reduce<number | null>(
      (min, p) => (p.expiresAt && (min === null || p.expiresAt < min) ? p.expiresAt : min),
      null
    );
    if (next === null) return;
    const t = window.setTimeout(loadPins, Math.max(1000, next - Date.now() + 500));
    return () => window.clearTimeout(t);
  }, [pins, loadPins]);

  useSocketEvent<{ chatId?: string }>(
    "chat:pins",
    (e) => {
      if (e?.chatId === chatId) loadPins();
    },
    [chatId, loadPins]
  );

  useSocketEvent<{ chatId?: string; messageId?: string; starred?: boolean }>(
    "stars:changed",
    (e) => {
      if (e?.chatId !== chatId || !e.messageId) return;
      const id = e.messageId;
      setStarredIds((cur) => {
        if (cur.has(id) === !!e.starred) return cur;
        const next = new Set(cur);
        if (e.starred) next.add(id);
        else next.delete(id);
        return next;
      });
    },
    [chatId]
  );

  /** Star / unstar with an instant local update; rolls back if the call fails. */
  const toggleStar = useCallback(
    async (messageId: string, starred: boolean) => {
      const apply = (on: boolean) =>
        setStarredIds((cur) => {
          const next = new Set(cur);
          if (on) next.add(messageId);
          else next.delete(messageId);
          return next;
        });
      apply(starred);
      try {
        await setMessageStar(chatId, messageId, starred);
      } catch (e) {
        apply(!starred);
        throw e;
      }
    },
    [chatId]
  );

  return { pins, starredIds, toggleStar, reloadPins: loadPins };
}
