"use client";

/**
 * NotificationProvider — wires the incoming-message chime to:
 *   * Socket: subscribes to `new_notification` on the shared Realtime socket.
 *   * User settings: GET /api/notification-settings on boot, PATCH on toggle.
 *   * Active chat: components call setActiveChatId(id) so we DON'T chime
 *     when the same conversation the user is reading right now receives a
 *     new message AND the tab is visible.
 *   * Tab visibility: chimes still fire when the tab is hidden, even on
 *     the active chat — the user can't see the new bubble.
 *
 * Mount once in AuthGate after RealtimeProvider + CompanySessionProvider.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { getJSON, patchJSON } from "@/lib/api";
import { useSocketEvent } from "@/lib/realtime";
import { notificationSound } from "@/lib/notification-sound";
import { useAuth } from "@/components/AuthGate";

export type NotificationSettings = {
  soundEnabled: boolean;
  volume: number;                  // 0..100
  muteUntil: number | null;        // ms since epoch
  quietHoursStart: number | null;  // 0..23
  quietHoursEnd: number | null;    // 0..23
  updatedAt?: number;
};

type NotificationPayload = {
  sessionId?: string;
  chatId: string;
  messageId: string;
  customerName: string | null;
  preview: string;
  ts: number;
  incoming: boolean;
};

type Ctx = {
  settings: NotificationSettings | null;
  setActiveChatId: (id: string | null) => void;
  updateSettings: (patch: Partial<NotificationSettings>) => Promise<void>;
  refreshSettings: () => Promise<void>;
};

const NotificationCtx = createContext<Ctx | null>(null);

const SETTINGS_PATH = "/api/notification-settings";

function inQuietHours(start: number | null, end: number | null) {
  if (start === null || end === null) return false;
  if (start === end) return false;
  const h = new Date().getHours();
  if (start < end) return h >= start && h < end;
  // Wraps midnight, e.g. 22 → 7.
  return h >= start || h < end;
}

export function NotificationProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const [settings, setSettings] = useState<NotificationSettings | null>(null);

  // Refs — read inside the socket handler, never trigger re-subscription.
  const settingsRef = useRef<NotificationSettings | null>(null);
  const activeChatRef = useRef<string | null>(null);
  const visibleRef = useRef<boolean>(true);

  // Mirror state into ref so the socket handler always sees the latest.
  settingsRef.current = settings;

  // Init audio + visibility watcher once.
  useEffect(() => {
    notificationSound.init();
    if (typeof document === "undefined") return;
    visibleRef.current = document.visibilityState === "visible";
    const onVis = () => {
      visibleRef.current = document.visibilityState === "visible";
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Load settings on user change. Defaults are applied server-side, so a
  // fresh user lands on { soundEnabled: true, volume: 80, ... }.
  const refreshSettings = useCallback(async () => {
    if (!user) {
      setSettings(null);
      return;
    }
    try {
      const s = await getJSON<NotificationSettings>(SETTINGS_PATH, { noStore: true });
      setSettings(s);
      notificationSound.setVolume((s?.volume ?? 80) / 100);
    } catch {
      // Endpoint missing or auth failed — fall back to permissive defaults
      // so the UI keeps working. Users without a row land on the create
      // path on their next request.
      const fallback: NotificationSettings = {
        soundEnabled: true,
        volume: 80,
        muteUntil: null,
        quietHoursStart: null,
        quietHoursEnd: null,
      };
      setSettings(fallback);
      notificationSound.setVolume(0.8);
    }
  }, [user?.id]);

  useEffect(() => {
    refreshSettings();
  }, [refreshSettings]);

  // Subscribe to the socket event. useSocketEvent handles attach/detach
  // and survives socket reconnects.
  useSocketEvent<NotificationPayload>("new_notification", (payload) => {
    if (!payload || !payload.incoming) return;
    if (!user) return;
    const s = settingsRef.current;
    if (!s || !s.soundEnabled) return;
    if (s.muteUntil && Date.now() < s.muteUntil) return;
    if (inQuietHours(s.quietHoursStart, s.quietHoursEnd)) return;

    // Suppress the chime ONLY when both conditions hold:
    //   * the user is actively reading the same chat AND
    //   * the tab is visible.
    // If either is false (different chat OR tab hidden), the user has not
    // necessarily seen the message yet and the chime is justified.
    const sameChat = activeChatRef.current && activeChatRef.current === payload.chatId;
    if (sameChat && visibleRef.current) return;

    notificationSound.play();
  });

  const setActiveChatId = useCallback((id: string | null) => {
    activeChatRef.current = id;
  }, []);

  const updateSettings = useCallback(async (patch: Partial<NotificationSettings>) => {
    const next = await patchJSON<NotificationSettings>(SETTINGS_PATH, patch);
    setSettings(next);
    notificationSound.setVolume((next?.volume ?? 80) / 100);
  }, []);

  const value = useMemo<Ctx>(
    () => ({ settings, setActiveChatId, updateSettings, refreshSettings }),
    [settings, setActiveChatId, updateSettings, refreshSettings]
  );

  return <NotificationCtx.Provider value={value}>{children}</NotificationCtx.Provider>;
}

/**
 * Full notification context: settings, mutation, active-chat hook.
 */
export function useNotification(): Ctx {
  const v = useContext(NotificationCtx);
  if (!v) {
    throw new Error("useNotification must be used inside NotificationProvider");
  }
  return v;
}

/**
 * Thin imperative hook for components that want to fire the chime
 * directly (rare — most consumers rely on the auto-wired socket handler).
 */
export function useNotificationSound() {
  return {
    play: () => notificationSound.play(),
    setVolume: (v: number) => notificationSound.setVolume(v),
  };
}
