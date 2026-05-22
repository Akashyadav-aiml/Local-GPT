"use client";
import { useEffect, useState } from "react";
import { useSocketEvent } from "@/lib/realtime";

export type SyncState = {
  sessionId: string;
  active: boolean;
  chatsTotal: number;
  messagesTotal: number;
  contactsTotal: number;
  isLatest: boolean;
  startedAt: number | null;
  completedAt: number | null;
  lastEventAt: number | null;
};

const initial: SyncState = {
  sessionId: "",
  active: false,
  chatsTotal: 0,
  messagesTotal: 0,
  contactsTotal: 0,
  isLatest: false,
  startedAt: null,
  completedAt: null,
  lastEventAt: null,
};

/**
 * Tracks history-sync progress for a single session.
 *
 * Three events arrive over the socket:
 *   sync:start    — initial pairing connected, Baileys about to stream history
 *   sync:progress — each `messaging-history.set` chunk lands; cumulative totals
 *   sync:complete — final chunk (`isLatest: true`) or idle-watchdog fired
 *
 * Filter strictly by sessionId so a previous-session leak (server bug or stale
 * subscription) can never paint the wrong banner.
 */
export function useSyncState(sessionId: string | null): SyncState {
  const [state, setState] = useState<SyncState>({ ...initial, sessionId: sessionId || "" });

  // Reset whenever the user switches accounts.
  useEffect(() => {
    setState({ ...initial, sessionId: sessionId || "" });
  }, [sessionId]);

  useSocketEvent<SyncState>(
    "sync:start",
    (p) => {
      if (!sessionId || p?.sessionId !== sessionId) return;
      setState((cur) => ({ ...cur, ...p, active: true }));
    },
    [sessionId]
  );

  useSocketEvent<SyncState>(
    "sync:progress",
    (p) => {
      if (!sessionId || p?.sessionId !== sessionId) return;
      setState((cur) => ({ ...cur, ...p, active: true }));
    },
    [sessionId]
  );

  useSocketEvent<SyncState>(
    "sync:complete",
    (p) => {
      if (!sessionId || p?.sessionId !== sessionId) return;
      setState((cur) => ({ ...cur, ...p, active: false }));
    },
    [sessionId]
  );

  return state;
}
