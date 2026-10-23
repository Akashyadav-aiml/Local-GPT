"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { getJSON } from "@/lib/api";
import {
  useOnReconnect,
  useRealtime,
  useSocketEvent,
} from "@/lib/realtime";
import type { Chat } from "@/lib/types";

const POLL_INTERVAL_MS = 15_000;

// Stable order = (lastTs DESC, id ASC). Without the id tiebreak two chats
// with identical lastTs (common when two senders' first message lands in
// the same Baileys batch) flip positions every time a chat:update event
// fires, producing visible churn in the chat list.
function sortChats(list: Chat[]): Chat[] {
  return [...list].sort((a, b) => {
    const ta = b.lastTs || 0;
    const tb = a.lastTs || 0;
    if (ta !== tb) return ta - tb;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function applyDelta(cur: Chat[], delta: Chat): Chat[] {
  const idx = cur.findIndex((c) => c.id === delta.id);
  // Same rule as the server's getAllChats: a 1:1 chat with no message yet is
  // not listed. Opening a group member's chat creates such a row, and a delta
  // for it (e.g. from marking it read) must not drop an empty chat into every
  // agent's list. It appears once a message lands and lastTs is set.
  if (idx < 0 && !delta.isGroup && !(delta.lastTs && delta.lastTs > 0)) return cur;
  const next = idx >= 0 ? cur.slice() : [delta, ...cur];
  if (idx >= 0) next[idx] = { ...next[idx], ...delta };
  return sortChats(next);
}

/**
 * Live chat list for a specific WhatsApp session.
 *
 * Hard tenant boundary: when `sessionId` changes, all in-flight state is
 * dropped and refetched against the new session. The socket events come in
 * via the session-scoped `wa:<id>` room, so events for other sessions can't
 * leak into this hook even if a future server change accidentally broadcasts.
 */
export function useChats(opts: { sessionId: string | null; enabled: boolean }) {
  const { sessionId, enabled } = opts;
  const rt = useRealtime();
  const [chats, setChats] = useState<Chat[]>([]);
  const [loaded, setLoaded] = useState(false);
  const mountedRef = useRef(true);
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refetch = useCallback(async () => {
    if (!enabled || !sessionId) return;
    try {
      // Shared inbox: all reads go through /api/wa/company. The sessionId
      // passed in is informational only — the server resolves the
      // company session itself. Keeping the param lets us race-guard
      // against stale responses if the company session id rotates.
      const cs = await getJSON<Chat[]>(`/api/wa/company/chats`);
      if (!mountedRef.current || sessionRef.current !== sessionId) return;
      setChats(sortChats(cs));
      setLoaded(true);
    } catch {
      // Swallow — socket events will repopulate.
    }
  }, [enabled, sessionId]);

  // Reset on session change BEFORE the new fetch lands so we don't display
  // the previous session's chats for even one frame.
  useEffect(() => {
    setChats([]);
    setLoaded(false);
  }, [sessionId]);

  useEffect(() => {
    if (!enabled || !sessionId) return;
    refetch();
  }, [enabled, sessionId, refetch]);

  useOnReconnect(refetch);

  // Tab returning to foreground = treat as a soft reconnect. The backend
  // persists messages 24×7, so the DB is the source of truth; refetch
  // ensures the user sees anything that landed while the tab was hidden.
  // Both visibilitychange AND window.focus, debounced to 5s so rapid
  // alt-tabs / dev-tools toggles don't cause a flicker storm.
  const lastRefetchAtRef = useRef(0);
  useEffect(() => {
    if (!enabled || !sessionId) return;
    const guarded = () => {
      const now = Date.now();
      if (now - lastRefetchAtRef.current < 5000) return;
      lastRefetchAtRef.current = now;
      refetch();
    };
    const onVis = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        guarded();
      }
    };
    const onFocus = () => guarded();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled, sessionId, refetch]);

  useSocketEvent<Chat[]>(
    "chats",
    (cs) => {
      if (!Array.isArray(cs) || !sessionRef.current) return;
      setChats(sortChats(cs));
      setLoaded(true);
    },
    [sessionId]
  );

  useSocketEvent<Chat>(
    "chat:update",
    (c) => {
      if (!c?.id || !sessionRef.current) return;
      setChats((cur) => applyDelta(cur, c));
    },
    [sessionId]
  );

  // `history_updated` fires after a /api/whatsapp/{resync,recover} run
  // commits new rows. Pull the canonical chat list from REST so
  // everything (avatars, last-message preview, ts ordering, unread
  // counters) updates atomically — chat:update deltas wouldn't cover
  // chats whose first persisted row landed during the recovery.
  useSocketEvent<{ sessionId?: string; reason?: string }>(
    "history_updated",
    () => {
      if (!sessionRef.current) return;
      refetch();
    },
    [sessionId, refetch]
  );

  // `reset` = the session's data was wiped (a different number paired, or
  // the phone logged the device out). Reload so the old account's chats go.
  useSocketEvent<{ sessionId?: string; reason?: string }>(
    "reset",
    () => {
      if (!sessionRef.current) return;
      refetch();
    },
    [sessionId, refetch]
  );

  // Avatar update lands when avatars.js downloads a fresh profile
  // picture (first sight, 24h refresh, lazy on-open, or admin re-sync).
  // Patch the chat row in place so the sidebar swaps from initials to
  // the photo without a network refetch. Backend ships `?v=<ts>` on
  // the URL so the browser cache always re-fetches.
  //
  // Subscribes to BOTH event names — `avatar:updated` is the spec
  // canonical, `contact_avatar_updated` is the legacy alias. Same
  // payload shape, same handler.
  const onAvatarEvt = (e: { chatId?: string; jid?: string; profilePhotoUrl?: string | null; avatarUrl?: string | null }) => {
    const id = e?.chatId || e?.jid;
    const url = e?.profilePhotoUrl ?? e?.avatarUrl ?? null;
    if (!id) return;
    setChats((cur) =>
      cur.map((c) => (c.id === id ? { ...c, avatarUrl: url } : c))
    );
  };
  useSocketEvent("avatar:updated", onAvatarEvt, []);
  useSocketEvent("contact_avatar_updated", onAvatarEvt, []);

  // Polling fallback only while disconnected.
  useEffect(() => {
    if (!enabled || !sessionId) return;
    if (rt?.state === "connected") return;
    const t = setInterval(refetch, POLL_INTERVAL_MS);
    return () => clearInterval(t);
  }, [enabled, sessionId, rt?.state, refetch]);

  return { chats, loaded, refetch };
}
