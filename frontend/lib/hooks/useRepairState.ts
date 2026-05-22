"use client";
import { useEffect, useState } from "react";
import { useSocketEvent } from "@/lib/realtime";

export type RepairState = {
  sessionId: string;
  active: boolean;
  repaired: number;
  candidates: number;
  messagesAffected: number;
  skipped: number;
};

const initial: RepairState = {
  sessionId: "",
  active: false,
  repaired: 0,
  candidates: 0,
  messagesAffected: 0,
  skipped: 0,
};

/**
 * Tracks historical sender-name repair progress for a single session.
 *
 * Two events arrive over the socket (mirrors useSyncState):
 *   repair:progress  — per batch; cumulative {repaired, candidates, messagesAffected}
 *   repair:complete  — final summary; sets active:false
 *
 * Filter strictly by sessionId so a stale subscription can't paint the wrong
 * banner. The repair backfills the contacts table; the backend separately
 * emits `history_updated` (already wired in useMessages/useChats) so open
 * threads refetch and relabel without a manual reload.
 */
export function useRepairState(sessionId: string | null): RepairState {
  const [state, setState] = useState<RepairState>({ ...initial, sessionId: sessionId || "" });

  useEffect(() => {
    setState({ ...initial, sessionId: sessionId || "" });
  }, [sessionId]);

  useSocketEvent<RepairState>(
    "repair:progress",
    (p) => {
      if (!sessionId || p?.sessionId !== sessionId) return;
      setState((cur) => ({ ...cur, ...p, active: true }));
    },
    [sessionId]
  );

  useSocketEvent<RepairState>(
    "repair:complete",
    (p) => {
      if (!sessionId || p?.sessionId !== sessionId) return;
      setState((cur) => ({ ...cur, ...p, active: false }));
    },
    [sessionId]
  );

  return state;
}
