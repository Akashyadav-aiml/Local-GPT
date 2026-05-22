"use client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  WhatsAppSession,
  createSession as apiCreate,
  deleteSession as apiDelete,
  listSessions,
} from "./sessions";
import { useRealtime, useSocketEvent } from "./realtime";

const ACTIVE_SESSION_KEY = "wa.activeSessionId";

type Ctx = {
  sessions: WhatsAppSession[];
  active: WhatsAppSession | null;
  activeId: string | null;
  loading: boolean;
  refresh: () => Promise<void>;
  selectSession: (id: string | null) => void;
  createSession: (label?: string) => Promise<WhatsAppSession>;
  deleteSession: (id: string) => Promise<void>;
};

const SessionCtx = createContext<Ctx | null>(null);

/**
 * Tracks which paired WhatsApp account this browser is looking at.
 *
 *   - `activeId` is persisted in localStorage so a refresh keeps you on the
 *     same account.
 *   - When `activeId` changes, the socket is told to unsubscribe from the
 *     old room and subscribe to the new one — that's the single hand-off
 *     point where stale chats/messages get cleared from view.
 *   - Every component that reads chat/message data subscribes via the
 *     hooks below, which take `activeId` as a key so React tears down old
 *     state on switch.
 */
export function WhatsAppSessionProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: React.ReactNode;
}) {
  const rt = useRealtime();
  const [sessions, setSessions] = useState<WhatsAppSession[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const subscribedRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    try {
      const rows = await listSessions();
      setSessions(rows);
      // Reconcile activeId with what the server knows. If the persisted id
      // no longer exists (session was deleted), fall back to the first one
      // or null.
      const persisted =
        typeof window !== "undefined"
          ? window.localStorage.getItem(ACTIVE_SESSION_KEY)
          : null;
      setActiveId((cur) => {
        const candidate = cur ?? persisted ?? null;
        if (candidate && rows.some((r) => r.id === candidate)) return candidate;
        return rows[0]?.id ?? null;
      });
    } finally {
      setLoading(false);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setSessions([]);
      setActiveId(null);
      return;
    }
    refresh();
  }, [enabled, refresh]);

  // Persist active session id so a page refresh restores the same view.
  useEffect(() => {
    if (typeof window === "undefined") return;
    if (activeId) window.localStorage.setItem(ACTIVE_SESSION_KEY, activeId);
    else window.localStorage.removeItem(ACTIVE_SESSION_KEY);
  }, [activeId]);

  // Socket room management — leave the old room, join the new one, replay
  // initial state. This is the seam that prevents cross-session leakage.
  useEffect(() => {
    const sock = rt?.socket;
    if (!sock) return;
    const prev = subscribedRef.current;
    if (prev && prev !== activeId) {
      sock.emit("wa:unsubscribe", { sessionId: prev });
    }
    if (activeId && activeId !== prev) {
      sock.emit("wa:subscribe", { sessionId: activeId });
    }
    subscribedRef.current = activeId;
  }, [rt?.socket, activeId, rt?.state]);

  // Re-subscribe after a reconnect — the server-side socket may have rolled.
  useEffect(() => {
    const sock = rt?.socket;
    if (!sock) return;
    const onConnect = () => {
      if (activeId) sock.emit("wa:subscribe", { sessionId: activeId });
    };
    sock.on("connect", onConnect);
    return () => {
      sock.off("connect", onConnect);
    };
  }, [rt?.socket, activeId]);

  // Server announces a session reset (e.g. logged out from phone). Wipe
  // local state for that session and refresh the list.
  useEffect(() => {
    const sock = rt?.socket;
    if (!sock) return;
    const onReset = (p: { sessionId: string }) => {
      if (!p?.sessionId) return;
      refresh();
    };
    sock.on("reset", onReset);
    return () => {
      sock.off("reset", onReset);
    };
  }, [rt?.socket, refresh]);

  // Live-patch the sessions array when the backend tells us a pairing's
  // status changed. Without this, `active.connected` is stuck at whatever
  // value the initial REST list returned (usually `false` immediately
  // after pairing) — so the widget would never flip from QR mode to
  // chat mode without a manual page reload.
  useSocketEvent<{ connected: boolean; sessionId?: string }>(
    "status",
    (p) => {
      if (!p?.sessionId) return;
      setSessions((cur) =>
        cur.map((s) =>
          s.id === p.sessionId
            ? { ...s, live: true, connected: !!p.connected, status: p.connected ? "connected" : "disconnected" }
            : s
        )
      );
    },
    []
  );

  useSocketEvent<{ sessionId?: string }>(
    "ready",
    (p) => {
      if (!p?.sessionId) return;
      setSessions((cur) =>
        cur.map((s) =>
          s.id === p.sessionId
            ? { ...s, live: true, connected: true, status: "connected" }
            : s
        )
      );
    },
    []
  );

  const selectSession = useCallback((id: string | null) => {
    setActiveId(id);
  }, []);

  const createSession = useCallback(
    async (label?: string) => {
      const row = await apiCreate(label);
      await refresh();
      setActiveId(row.id);
      return row;
    },
    [refresh]
  );

  const deleteSession = useCallback(
    async (id: string) => {
      // Pre-emptively flip away so the UI doesn't render against a soon-to-be
      // deleted session for a frame.
      if (activeId === id) setActiveId(null);
      await apiDelete(id);
      await refresh();
    },
    [refresh, activeId]
  );

  const active = useMemo(
    () => sessions.find((s) => s.id === activeId) || null,
    [sessions, activeId]
  );

  const value = useMemo<Ctx>(
    () => ({
      sessions,
      active,
      activeId,
      loading,
      refresh,
      selectSession,
      createSession,
      deleteSession,
    }),
    [sessions, active, activeId, loading, refresh, selectSession, createSession, deleteSession]
  );

  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>;
}

export function useWhatsAppSessions(): Ctx {
  const ctx = useContext(SessionCtx);
  if (!ctx) {
    return {
      sessions: [],
      active: null,
      activeId: null,
      loading: false,
      refresh: async () => {},
      selectSession: () => {},
      createSession: async () => {
        throw new Error("not in session provider");
      },
      deleteSession: async () => {},
    };
  }
  return ctx;
}
