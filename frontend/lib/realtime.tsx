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
import type { Socket } from "socket.io-client";
import { getSocket } from "./socket";

type ConnectionState = "connecting" | "connected" | "disconnected";

type Ctx = {
  socket: Socket;
  state: ConnectionState;
  whatsappReady: boolean;
  setWhatsappReady: (v: boolean) => void;
};

const RealtimeCtx = createContext<Ctx | null>(null);

/**
 * Single source of truth for the socket connection + the WhatsApp pairing
 * "ready" flag. Mounted once at the layout level so every page/component
 * shares one socket and one connection-state value.
 *
 * Why this exists:
 *  - Previously every component called getSocket() and tracked its own
 *    "ready" boolean. That created stale subscriptions, duplicate fetches
 *    on remount, and a brief window where chat events were emitted but
 *    no listener was attached yet.
 *  - With this provider, listeners attach as soon as the socket exists,
 *    and components can read `state` to render reconnect banners.
 */
export function RealtimeProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: React.ReactNode;
}) {
  const [state, setState] = useState<ConnectionState>("connecting");
  const [whatsappReady, setWhatsappReady] = useState(false);
  const socketRef = useRef<Socket | null>(null);

  if (!socketRef.current && enabled) {
    socketRef.current = getSocket();
  }

  useEffect(() => {
    if (!enabled) {
      setState("disconnected");
      setWhatsappReady(false);
      return;
    }

    const sock = getSocket();
    socketRef.current = sock;
    if (!sock.connected) {
      sock.connect();
      setState("connecting");
    } else {
      setState("connected");
    }

    const onConnect = () => setState("connected");
    const onDisconnect = () => setState("disconnected");
    const onReconnectAttempt = () => setState("connecting");
    const onWaStatus = (s: { connected: boolean }) => {
      setWhatsappReady(!!s?.connected);
    };
    const onWaReady = () => setWhatsappReady(true);

    sock.on("connect", onConnect);
    sock.on("disconnect", onDisconnect);
    sock.io.on("reconnect_attempt", onReconnectAttempt);
    sock.on("status", onWaStatus);
    sock.on("ready", onWaReady);

    return () => {
      sock.off("connect", onConnect);
      sock.off("disconnect", onDisconnect);
      sock.io.off("reconnect_attempt", onReconnectAttempt);
      sock.off("status", onWaStatus);
      sock.off("ready", onWaReady);
    };
  }, [enabled]);

  const value = useMemo<Ctx | null>(() => {
    if (!enabled || !socketRef.current) return null;
    return {
      socket: socketRef.current,
      state,
      whatsappReady,
      setWhatsappReady,
    };
  }, [enabled, state, whatsappReady]);

  return <RealtimeCtx.Provider value={value}>{children}</RealtimeCtx.Provider>;
}

export function useRealtime(): Ctx | null {
  return useContext(RealtimeCtx);
}

export function useConnectionState(): ConnectionState {
  const rt = useContext(RealtimeCtx);
  return rt?.state ?? "disconnected";
}

export function useWhatsAppReady(): {
  ready: boolean;
  setReady: (v: boolean) => void;
} {
  const rt = useContext(RealtimeCtx);
  return {
    ready: rt?.whatsappReady ?? false,
    setReady: rt?.setWhatsappReady ?? (() => {}),
  };
}

/**
 * Subscribe to a socket event for the lifetime of the calling component.
 * Stable wrapper around socket.on/off that guarantees cleanup even if the
 * handler identity changes — without forcing the caller to memoize.
 */
export function useSocketEvent<T = any>(
  event: string,
  handler: (payload: T) => void,
  deps: React.DependencyList = []
) {
  const rt = useContext(RealtimeCtx);
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    const sock = rt?.socket;
    if (!sock) return;
    const cb = (p: T) => handlerRef.current(p);
    sock.on(event, cb);
    return () => {
      sock.off(event, cb);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rt?.socket, event, ...deps]);
}

/**
 * Fire `cb` every time the socket reconnects (connect event after a prior
 * disconnect). Use this to refetch state that may have diverged during the
 * outage. Skips the initial connect.
 */
export function useOnReconnect(cb: () => void, deps: React.DependencyList = []) {
  const rt = useContext(RealtimeCtx);
  const sawDisconnect = useRef(false);
  const cbRef = useRef(cb);
  cbRef.current = cb;

  useEffect(() => {
    const sock = rt?.socket;
    if (!sock) return;
    const onDisc = () => {
      sawDisconnect.current = true;
    };
    const onConn = () => {
      if (sawDisconnect.current) {
        sawDisconnect.current = false;
        cbRef.current();
      }
    };
    sock.on("disconnect", onDisc);
    sock.on("connect", onConn);
    return () => {
      sock.off("disconnect", onDisc);
      sock.off("connect", onConn);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rt?.socket, ...deps]);
}
