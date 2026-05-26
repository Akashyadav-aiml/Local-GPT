"use client";

/**
 * Real-time multi-agent typing indicator for a single chat.
 *
 * Pure ephemeral frontend state — never persisted. Pairs with the existing
 * `agent:typing` socket gateway (backend/server.js:757) that fans out
 * AGENT_TYPING to every socket in `wa:<sessionId>`, including the sender;
 * we filter ourselves out client-side.
 *
 * Each AGENT_TYPING payload carries `until = now + 10s`. We drop entries
 * whose `until` has lapsed on a 1s tick, so a closed tab / disconnected
 * agent / restarted backend self-clears without any further coordination.
 *
 * Outgoing emit is rate-limited: while the user is in a typing burst we
 * heartbeat once every HEARTBEAT_MS so the server can keep extending its
 * 10s `until` window without us paying a socket round-trip per keystroke.
 * An inactivity timer fires `isTyping:false` after IDLE_MS of no keystrokes.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useAuth } from "@/components/AuthGate";
import { useOnReconnect, useRealtime, useSocketEvent } from "@/lib/realtime";

const IDLE_MS = 2_500; // inactivity → emit isTyping:false
const HEARTBEAT_MS = 5_000; // re-emit isTyping:true during sustained typing
const DECAY_TICK_MS = 1_000; // expiry sweep cadence

type IncomingPayload = {
  sessionId?: string;
  chatId: string;
  userId: number;
  userName?: string | null;
  isTyping: boolean;
  until?: number;
};

export type TypingUser = {
  userId: number;
  userName: string;
  until: number;
};

export type TypingIndicator = {
  /** Other agents currently typing in this chat, in arrival order. */
  typingUsers: TypingUser[];
  /**
   * Inform the server about the local user's typing state. Idempotent.
   * Safe to call on every keystroke — internally heartbeats / debounces.
   */
  notifyTyping: (isTyping: boolean) => void;
};

export function useTypingIndicator(chatId: string | null): TypingIndicator {
  const rt = useRealtime();
  const { user } = useAuth();
  const myUserId = user?.id ?? null;

  // Map<userId, TypingUser> kept in a ref so the AGENT_TYPING handler can
  // mutate without re-subscribing; mirrored to state for render.
  const usersRef = useRef<Map<number, TypingUser>>(new Map());
  const [typingUsers, setTypingUsers] = useState<TypingUser[]>([]);

  const flush = useCallback(() => {
    setTypingUsers(Array.from(usersRef.current.values()));
  }, []);

  // Reset when switching chats — stale indicators from the previous chat
  // must not leak into the new one.
  useEffect(() => {
    usersRef.current.clear();
    flush();
  }, [chatId, flush]);

  // Reset on socket reconnect — anything the server held while we were
  // offline is gone; next AGENT_TYPING will repopulate.
  useOnReconnect(() => {
    usersRef.current.clear();
    flush();
  });

  // Consume server broadcasts. Filter to this chat, drop self.
  useSocketEvent<IncomingPayload>("AGENT_TYPING", (p) => {
    if (!p || !chatId || p.chatId !== chatId) return;
    if (myUserId !== null && p.userId === myUserId) return;
    const m = usersRef.current;
    if (p.isTyping) {
      m.set(p.userId, {
        userId: p.userId,
        userName: p.userName || "Agent",
        until: p.until ?? Date.now() + 10_000,
      });
    } else {
      m.delete(p.userId);
    }
    flush();
  });

  // Decay expired entries. Catches the "no isTyping:false ever arrived"
  // case (closed tab, backend restart, dropped packet).
  useEffect(() => {
    const t = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [uid, u] of usersRef.current) {
        if (u.until <= now) {
          usersRef.current.delete(uid);
          changed = true;
        }
      }
      if (changed) flush();
    }, DECAY_TICK_MS);
    return () => clearInterval(t);
  }, [flush]);

  // ---- outgoing emit (rate-limited) ----
  const lastEmittedTrueAtRef = useRef(0);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isTypingRef = useRef(false);

  const emit = useCallback(
    (isTyping: boolean) => {
      const sock = rt?.socket;
      if (!sock || !chatId) return;
      sock.emit("agent:typing", { chatId, isTyping });
    },
    [rt?.socket, chatId]
  );

  const clearIdleTimer = useCallback(() => {
    if (idleTimerRef.current) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const notifyTyping = useCallback(
    (isTyping: boolean) => {
      if (!chatId) return;
      if (isTyping) {
        const now = Date.now();
        // Heartbeat: only re-emit `true` once per HEARTBEAT_MS so a fast
        // typist isn't firing a socket frame per keystroke.
        if (!isTypingRef.current || now - lastEmittedTrueAtRef.current >= HEARTBEAT_MS) {
          emit(true);
          lastEmittedTrueAtRef.current = now;
          isTypingRef.current = true;
        }
        // Reset inactivity timer — IDLE_MS of silence after this keystroke
        // promotes to isTyping:false.
        clearIdleTimer();
        idleTimerRef.current = setTimeout(() => {
          if (isTypingRef.current) {
            isTypingRef.current = false;
            emit(false);
          }
          idleTimerRef.current = null;
        }, IDLE_MS);
      } else {
        clearIdleTimer();
        if (isTypingRef.current) {
          isTypingRef.current = false;
          emit(false);
        }
      }
    },
    [chatId, emit, clearIdleTimer]
  );

  // On chat switch / unmount, force-stop any in-flight typing state for the
  // previous chat. Without this a quick switch from Chat A to Chat B leaves
  // Chat A's indicator visible to other agents until the 10s server `until`
  // window lapses.
  useEffect(() => {
    return () => {
      clearIdleTimer();
      if (isTypingRef.current) {
        isTypingRef.current = false;
        // emit closure references the chatId we mounted with — exactly the
        // one we want to stop, even after `chatId` has already changed.
        emit(false);
      }
    };
  }, [chatId, emit, clearIdleTimer]);

  // Tab hidden → stop. The user isn't actually typing anymore.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => {
      if (document.visibilityState !== "visible") {
        notifyTyping(false);
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [notifyTyping]);

  return useMemo(
    () => ({ typingUsers, notifyTyping }),
    [typingUsers, notifyTyping]
  );
}

/**
 * Format a list of typing users into the canonical WhatsApp-style label.
 *   []                       → ""
 *   [a]                      → "a is typing…"
 *   [a, b]                   → "a and b are typing…"
 *   [a, b, c]                → "a, b and 1 other are typing…"
 *   [a, b, c, d]             → "a, b and 2 others are typing…"
 */
export function formatTypingLabel(users: TypingUser[]): string {
  if (users.length === 0) return "";
  if (users.length === 1) return `${users[0].userName} is typing…`;
  if (users.length === 2) {
    return `${users[0].userName} and ${users[1].userName} are typing…`;
  }
  const others = users.length - 2;
  return `${users[0].userName}, ${users[1].userName} and ${others} ${
    others === 1 ? "other" : "others"
  } are typing…`;
}
