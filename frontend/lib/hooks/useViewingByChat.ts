"use client";

/**
 * Aggregates AGENT_ACTIVE socket events into a per-chat list of agents
 * currently viewing each chat. Drives the small avatar-stack on ChatList
 * rows.
 *
 * Each AGENT_ACTIVE payload is treated as a 30s presence ping. Entries
 * older than DECAY_MS are pruned on a 5s tick so a closed tab / paused
 * agent disappears without a server-side coordination.
 */

import { useEffect, useMemo, useRef, useState } from "react";

import { useAuth } from "@/components/AuthGate";
import { useSocketEvent } from "@/lib/realtime";

const DECAY_MS = 30_000;
const SWEEP_MS = 5_000;

export type ViewingAgent = {
  userId: number;
  userName: string | null;
  lastSeenAt: number;
};

type AgentActivePayload = {
  chatId: string;
  userId: number;
  userName?: string | null;
  at?: number;
};

export function useViewingByChat() {
  const { user } = useAuth();
  const myId = user?.id ?? null;
  // chatId -> Map<userId, ViewingAgent>
  const mapRef = useRef<Map<string, Map<number, ViewingAgent>>>(new Map());
  const [byChat, setByChat] = useState<Record<string, ViewingAgent[]>>({});

  function recompute() {
    const out: Record<string, ViewingAgent[]> = {};
    for (const [chatId, agents] of mapRef.current) {
      const arr = [...agents.values()];
      if (arr.length) out[chatId] = arr;
    }
    setByChat(out);
  }

  useSocketEvent<AgentActivePayload>("AGENT_ACTIVE", (p) => {
    if (!p?.chatId || !p.userId) return;
    // Don't render ourselves — the active-chat indicator is for OTHER agents.
    if (myId && p.userId === myId) return;
    let agents = mapRef.current.get(p.chatId);
    if (!agents) {
      agents = new Map();
      mapRef.current.set(p.chatId, agents);
    }
    agents.set(p.userId, {
      userId: p.userId,
      userName: p.userName || null,
      lastSeenAt: p.at || Date.now(),
    });
    recompute();
  });

  // Periodic decay — drop entries older than DECAY_MS so a closed tab
  // self-clears. Don't tick if there's nothing tracked.
  useEffect(() => {
    const t = setInterval(() => {
      const cutoff = Date.now() - DECAY_MS;
      let changed = false;
      for (const [chatId, agents] of mapRef.current) {
        for (const [uid, agent] of agents) {
          if (agent.lastSeenAt < cutoff) {
            agents.delete(uid);
            changed = true;
          }
        }
        if (agents.size === 0) {
          mapRef.current.delete(chatId);
          changed = true;
        }
      }
      if (changed) recompute();
    }, SWEEP_MS);
    return () => clearInterval(t);
  }, []);

  return useMemo(
    () => ({
      byChat,
      viewersFor: (chatId: string) => byChat[chatId] || [],
    }),
    [byChat]
  );
}
