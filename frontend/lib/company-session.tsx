"use client";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { getJSON, postJSON } from "./api";
import { useSocketEvent } from "./realtime";

export type CompanySessionState = {
  paired: boolean;
  sessionId: string | null;
  label: string | null;
  /**
   * WhatsApp profile name of the currently-paired device (sock.user.name).
   * Populated by the backend on `connection.open`. Null before first
   * successful pair, or for older sessions that pre-date the field.
   */
  deviceName: string | null;
  phoneNumber: string | null;
  status: string | null;
  connected: boolean;
  hasQR: boolean;
  qr: string | null;
  isAdmin: boolean;
  canSend: boolean;
};

const initial: CompanySessionState = {
  paired: false,
  sessionId: null,
  label: null,
  deviceName: null,
  phoneNumber: null,
  status: null,
  connected: false,
  hasQR: false,
  qr: null,
  isAdmin: false,
  canSend: false,
};

type Ctx = {
  state: CompanySessionState;
  loading: boolean;
  /**
   * True once the first GET /api/wa/company has resolved (success or failure).
   * Presentation-only signal so the UI can avoid flashing the pairing/QR
   * screen before the real paired/connected state is known. Does not affect
   * any data flow — `state` and `loading` are unchanged.
   */
  initialized: boolean;
  refresh: () => Promise<void>;
  connect: () => Promise<void>;
  refreshQR: () => Promise<void>;
  disconnect: () => Promise<void>;
};

const CompanyCtx = createContext<Ctx | null>(null);

/**
 * Single source of truth for the shared company WhatsApp pairing.
 *
 *   - Polls GET /api/wa/company on mount + on every reconnect.
 *   - Subscribes to `status`, `ready`, `qr`, `reset` socket events to
 *     flip `connected` / `qr` without refetching.
 *   - Exposes admin-only mutators (connect / refreshQR / disconnect).
 *   - Employees see read-only state — the action methods throw 403 if
 *     called by a non-admin (server enforces; client guards too).
 */
export function CompanySessionProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: React.ReactNode;
}) {
  const [state, setState] = useState<CompanySessionState>(initial);
  const [loading, setLoading] = useState(false);
  const [initialized, setInitialized] = useState(false);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    setLoading(true);
    try {
      const r = await getJSON<CompanySessionState>("/api/wa/company");
      setState({ ...initial, ...r });
    } catch {
      // Leave previous state visible on transient errors.
    } finally {
      setLoading(false);
      setInitialized(true);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      setState(initial);
      setInitialized(false);
      return;
    }
    refresh();
  }, [enabled, refresh]);

  // Live status: admins emit `qr` on every rotation, all roles emit
  // `status` / `ready` / `reset` on the wa:<companySessionId> room.
  useSocketEvent<{ connected: boolean; sessionId?: string; company?: boolean }>(
    "status",
    (p) => {
      setState((cur) => ({
        ...cur,
        connected: !!p?.connected,
        // a non-company status from a legacy per-user session would not
        // include `sessionId === cur.sessionId`. Filter when known.
        ...(cur.sessionId && p?.sessionId && p.sessionId !== cur.sessionId
          ? {}
          : { paired: !!cur.sessionId || !!p?.connected || cur.paired }),
      }));
      // A (re)connect may be a newly paired number: reload the phone + profile
      // name the backend stored on connection.open, so everything that shows
      // or keys on the company number (header, "@You") follows the new one.
      if (p?.connected) refresh();
    },
    [refresh]
  );

  useSocketEvent<{ sessionId?: string }>(
    "ready",
    (_p) => {
      setState((cur) => ({ ...cur, connected: true }));
    },
    []
  );

  useSocketEvent<{ qr: string; sessionId?: string }>(
    "qr",
    (p) => {
      const dataUrl = typeof p === "string" ? p : p?.qr;
      if (!dataUrl) return;
      setState((cur) => ({ ...cur, qr: dataUrl, hasQR: true, connected: false }));
    },
    []
  );

  useSocketEvent<{ sessionId?: string }>(
    "reset",
    () => {
      refresh();
    },
    []
  );

  const connect = useCallback(async () => {
    await postJSON("/api/wa/company/connect", {});
    await refresh();
  }, [refresh]);

  const refreshQR = useCallback(async () => {
    setState((cur) => ({ ...cur, qr: null }));
    await postJSON("/api/wa/company/refresh-qr", {});
    await refresh();
  }, [refresh]);

  const disconnect = useCallback(async () => {
    await postJSON("/api/wa/company/disconnect", {});
    await refresh();
  }, [refresh]);

  const value = useMemo<Ctx>(
    () => ({ state, loading, initialized, refresh, connect, refreshQR, disconnect }),
    [state, loading, initialized, refresh, connect, refreshQR, disconnect]
  );

  return <CompanyCtx.Provider value={value}>{children}</CompanyCtx.Provider>;
}

export function useCompanySession(): Ctx {
  const ctx = useContext(CompanyCtx);
  if (!ctx) {
    return {
      state: initial,
      loading: false,
      initialized: false,
      refresh: async () => {},
      connect: async () => {},
      refreshQR: async () => {},
      disconnect: async () => {},
    };
  }
  return ctx;
}

/**
 * Digits of the company WhatsApp number ("919890848294" from
 * "919890848294:7"), or null before pairing. Mention renderers use it to show
 * a tag of the company number as "@You", the way WhatsApp labels yourself.
 */
export function useSelfDigits(): string | null {
  const { state } = useCompanySession();
  return state.phoneNumber ? String(state.phoneNumber).split(/[:@]/)[0] || null : null;
}
