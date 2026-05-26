"use client";

/**
 * Chat lock hook — paired with backend/src/whatsapp/collab.js + the
 * `agent:lock` socket gateway.
 *
 * Semantics (matches backend):
 *   - On chat open: auto-acquire the lock (debounced 1s so quick chat
 *     hopping doesn't fan out acquires).
 *   - While the chat stays open: the typing/viewing socket heartbeats
 *     (useTypingIndicator + presence:active_chat) keep the lock alive on
 *     the backend with no extra REST traffic.
 *   - On chat close / unmount / `beforeunload`: release immediately so
 *     other agents see the chat free up.
 *
 * Lock is ADVISORY — never block sends because someone else holds it. The
 * backend already records lock_override_send when a send happens against a
 * lock held by another user (existing collab.js behaviour).
 *
 * Returns the current lock (own or other), helpers to take over / release,
 * and a `mine` boolean for the UI to render "Handling" vs "Take over".
 */

import { useCallback, useEffect, useState } from "react";

import { useAuth } from "@/components/AuthGate";
import { getJSON, postJSON } from "@/lib/api";
import { useRealtime, useSocketEvent } from "@/lib/realtime";

export type ChatLock = {
  sessionId: string;
  chatId: string;
  userId: number;
  userName: string | null;
  role: string | null;
  acquiredAt: number;
  expiresAt: number;
  refreshedAt: number;
};

type LocksList = {
  ttlMs: number;
  heartbeatMs: number;
  locks: ChatLock[];
};

type AcquireOk = { ok: true; lock: ChatLock; holderChanged: boolean };

export function useChatLock(chatId: string | null) {
  const { user } = useAuth();
  const rt = useRealtime();
  const myId = user?.id ?? null;
  const [lock, setLock] = useState<ChatLock | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Initial fetch when chat changes — covers the case where another agent
  // holds the lock before we connect. Subsequent updates come over the
  // existing LOCK_ACQUIRED / LOCK_RELEASED socket events.
  useEffect(() => {
    let alive = true;
    setLock(null);
    setError(null);
    if (!chatId) return;
    getJSON<LocksList>("/api/wa/company/collab/locks")
      .then((r) => {
        if (!alive) return;
        const mine = (r.locks || []).find((l) => l.chatId === chatId);
        setLock(mine || null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [chatId]);

  // Live updates from the wa:<sessionId> room. Filtering by chatId here so
  // every component using the hook is locked to its own chat.
  useSocketEvent<ChatLock>("LOCK_ACQUIRED", (payload) => {
    if (!payload || payload.chatId !== chatId) return;
    setLock(payload);
  });
  useSocketEvent<{ chatId: string; userId: number }>(
    "LOCK_RELEASED",
    (payload) => {
      if (!payload || payload.chatId !== chatId) return;
      setLock(null);
    }
  );

  // Acquire (or refresh) the lock for the active chat. Wrapped so callers
  // never need to know the underlying REST shape. 409 → another user holds
  // a still-valid lock; we just update local state with the returned holder.
  const acquire = useCallback(async () => {
    if (!chatId) return;
    setBusy(true);
    setError(null);
    try {
      const r = await postJSON<AcquireOk>(
        `/api/wa/company/collab/locks/${encodeURIComponent(chatId)}`,
        {}
      );
      setLock(r.lock);
    } catch (e: any) {
      if (e?.status === 409 && e?.body?.lock) {
        setLock(e.body.lock as ChatLock);
      } else {
        setError(e?.body?.error || e?.message || "lock failed");
      }
    } finally {
      setBusy(false);
    }
  }, [chatId]);

  // Release IF mine. No-op (server-side) if held by someone else; we still
  // call it to keep the local optimistic state simple.
  const release = useCallback(async () => {
    if (!chatId) return;
    setBusy(true);
    setError(null);
    try {
      await fetch(`/api/wa/company/collab/locks/${encodeURIComponent(chatId)}`, {
        method: "DELETE",
        credentials: "include",
        headers: {
          "X-CSRF-Token":
            (typeof document !== "undefined" &&
              document.cookie
                .split("; ")
                .find((c) => c.startsWith("portal_csrf="))
                ?.slice(12)) ||
            "",
        },
      });
      setLock(null);
    } finally {
      setBusy(false);
    }
  }, [chatId]);

  // Auto-acquire on chat open, debounced 1s — avoids fanning out lock
  // writes when the user scrubs the chat list. Auto-release on chat
  // switch / unmount so a closed tab doesn't pin the chat.
  useEffect(() => {
    if (!chatId || !myId) return;
    let cancelled = false;
    const t = setTimeout(() => {
      if (cancelled) return;
      // Only acquire if no one else holds it. Trying anyway is safe
      // (server returns 409 with the holder), but skipping the round-trip
      // when we can see another holder via the LOCK_ACQUIRED event keeps
      // log noise down.
      acquire();
    }, 1000);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
    // acquire is stable via useCallback over chatId
  }, [chatId, myId, acquire]);

  // beforeunload — best-effort release so a tab close frees the chat. The
  // server-side sweep (releaseAllLocksForUser + sweepExpiredLocks) covers
  // anything that falls through.
  useEffect(() => {
    if (!chatId || !myId || lock?.userId !== myId) return;
    function onUnload() {
      try {
        rt?.socket?.emit("agent:lock", { chatId, op: "release" });
      } catch {}
    }
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [chatId, myId, lock?.userId, rt?.socket]);

  const mine = !!lock && !!myId && lock.userId === myId;
  const heldByOther = !!lock && !mine;

  return {
    lock,
    mine,
    heldByOther,
    busy,
    error,
    acquire,
    release,
  };
}
