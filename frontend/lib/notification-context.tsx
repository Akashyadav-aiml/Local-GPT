"use client";

/**
 * NotificationProvider — the SINGLE subscriber to the realtime notification +
 * chat-delta stream. Owns everything a new inbound WhatsApp message triggers:
 *
 *   * Sound chime          — `notificationSound` (single audio element, debounced)
 *   * Desktop popup         — `notificationDesktop` (Web Notifications API)
 *   * Global unread total   — derived from the authoritative `chats` /
 *                             `chat:update` socket payloads (+ a REST seed),
 *                             so the sidebar badge and tab title stay correct
 *                             from any page, with no manual increment guesswork.
 *   * Browser tab title     — `(N) 4XBO Support` prefix while unread > 0.
 *
 * Why one provider owns all of it:
 *   - Exactly one `new_notification` listener exists (spec rule #5). The shared
 *     `useSocketEvent` does socket.off → socket.on with cleanup, so even across
 *     reconnects and Fast-Refresh there is never a duplicate handler.
 *   - The chime/popup share one suppression policy (active chat + visibility +
 *     mute + quiet hours), defined once here.
 *
 * Mount once in AuthGate AFTER RealtimeProvider + CompanySessionProvider.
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
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { getJSON, patchJSON, postForm, deleteJSON, mediaUrl } from "@/lib/api";
import { useSocketEvent, useOnReconnect, useRealtime } from "@/lib/realtime";
import { notificationSound } from "@/lib/notification-sound";
import {
  notificationDesktop,
  type DesktopPermission,
} from "@/lib/notification-desktop";
import { useCompanySession } from "@/lib/company-session";
import { useAuth } from "@/components/AuthGate";
import { getMyPresence, type PresenceStatus, type PresenceBroadcast } from "@/lib/presence";
import type { Chat } from "@/lib/types";
import { OPEN_TICKET_NOTES_EVENT, ticketNotesHref } from "@/lib/ticketing";

export type NotificationSettings = {
  soundEnabled: boolean;
  desktopEnabled: boolean;
  volume: number; // 0..100
  muteUntil: number | null; // ms since epoch
  quietHoursStart: number | null; // 0..23
  quietHoursEnd: number | null; // 0..23
  timeZone?: string | null; // IANA zone the quiet hours were set in; the push gate reads hours there
  /** The user's uploaded chime; null = the default one. */
  customSound?: { name: string; updatedAt: number } | null;
  updatedAt?: number;
};

const SOUND_PATH = "/api/notification-settings/sound";

/** Point the shared chime at these settings' volume and sound. */
function applySound(s: NotificationSettings | null) {
  notificationSound.setVolume((s?.volume ?? 80) / 100);
  // ?v= changes with every upload, so the cached copy is never stale.
  notificationSound.setSource(s?.customSound ? mediaUrl(`${SOUND_PATH}?v=${s.customSound.updatedAt}`) : null);
}

type NotificationPayload = {
  sessionId?: string;
  chatId: string;
  messageId: string;
  customerName: string | null;
  preview: string;
  avatar?: string | null;
  ts: number;
  timestamp?: number;
  incoming: boolean;
};

// Teammate @mention inside an Internal Note. A NEW, additive socket event
// delivered only to the mentioned user's personal room (see collab-routes.js).
// Entirely independent of the `new_notification` pipeline above.
type NoteMentionPayload = {
  sessionId?: string;
  chatId: string;
  noteId: number;
  fromUserId: number;
  fromUserName: string | null;
  preview: string;
  ts: number;
};

// Teammate @mention inside a sent WhatsApp message (composer picker). Sibling of
// NoteMentionPayload — fired by the additive /collab/mention-notify route to the
// mentioned user's room only. Independent of the send + new_notification paths.
type ChatMentionPayload = {
  sessionId?: string;
  chatId: string;
  messageId: string | null;
  fromUserId: number;
  fromUserName: string | null;
  preview: string;
  ts: number;
};

// Teammate @mention in a ticket's internal note (ticketing/routes.js), sent to
// the mentioned user's room only. Independent of the paths above.
type TicketMentionPayload = {
  sessionId?: string;
  ticketId: number;
  ticketNo: string;
  subject: string;
  fromUserId: number;
  fromUserName: string | null;
  preview: string;
  ts: number;
};

type Ctx = {
  settings: NotificationSettings | null;
  /** Live count summed across all chats (drives sidebar badge + tab title). */
  unreadTotal: number;
  /** Per-employee unread count per chat (drives the per-chat list badge). */
  unreadByChat: Map<string, number>;
  /** Per-chat count of unseen teammate @mentions in Internal Notes. */
  mentionUnreadByChat: Map<string, number>;
  /** Clear the mention indicator for a chat (called when its notes are viewed). */
  clearMentionUnread: (chatId: string) => void;
  /** Current desktop-notification permission state. */
  desktopPermission: DesktopPermission;
  /** Prompt for desktop permission. Call from a click handler. */
  requestDesktopPermission: () => Promise<DesktopPermission>;
  setActiveChatId: (id: string | null) => void;
  updateSettings: (patch: Partial<NotificationSettings>) => Promise<void>;
  /** Upload an audio file as this user's chime (all their devices). */
  uploadSound: (file: File) => Promise<void>;
  /** Back to the default chime. */
  resetSound: () => Promise<void>;
  refreshSettings: () => Promise<void>;
};

const NotificationCtx = createContext<Ctx | null>(null);

const SETTINGS_PATH = "/api/notification-settings";
const BASE_TITLE = "4XBO Support";
// A burst of messages from the same chat collapses into ONE desktop card
// ("Rahul (4 new messages)"). The running count resets after this much quiet
// so a later lone message shows the normal "Name: preview" form again.
const AGG_IDLE_MS = 30_000;

function inQuietHours(start: number | null, end: number | null) {
  if (start === null || end === null) return false;
  if (start === end) return false;
  const h = new Date().getHours();
  if (start < end) return h >= start && h < end;
  // Wraps midnight, e.g. 22 → 7.
  return h >= start || h < end;
}

function isMuted(s: NotificationSettings) {
  return !!s.muteUntil && Date.now() < s.muteUntil;
}

/** This device's IANA time zone ("Asia/Kolkata"). Saved with quiet hours so the
 *  server's push gate reads the hour where the user is, not in its own zone. */
export function localTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** True when the user has clearly already seen this message → no alert. */
function isReadingNow(activeChatId: string | null, payloadChatId: string, visible: boolean) {
  return !!activeChatId && activeChatId === payloadChatId && visible;
}

export function NotificationProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const { state: company } = useCompanySession();
  const router = useRouter();
  const rt = useRealtime();

  const [settings, setSettings] = useState<NotificationSettings | null>(null);
  const [unreadTotal, setUnreadTotal] = useState(0);
  // Reactive per-chat unread (per-employee). Mirrors unreadMapRef so the
  // ChatList badge re-renders; the ref stays the hot-path source of truth.
  const [unreadByChat, setUnreadByChat] = useState<Map<string, number>>(new Map());
  const [desktopPermission, setDesktopPermission] = useState<DesktopPermission>(
    notificationDesktop.permission
  );
  // Per-chat count of unseen teammate @mentions in Internal Notes. Separate
  // from the WhatsApp message unread above — driven only by the additive
  // `note:mention` socket event.
  const [mentionUnreadByChat, setMentionUnreadByChat] = useState<Map<string, number>>(
    new Map()
  );
  const mentionUnreadRef = useRef<Map<string, number>>(new Map());

  // Refs — read inside socket handlers, never trigger re-subscription.
  const settingsRef = useRef<NotificationSettings | null>(null);
  const activeChatRef = useRef<string | null>(null);
  const visibleRef = useRef<boolean>(true);
  // This user's own Online/Offline state (the presence toggle). Source of
  // truth for in-app alert suppression: when "offline" the chime + popup are
  // skipped, mirroring the backend push gate. Defaults to "online" so a slow
  // initial fetch never silences a legit alert (fail-open, matching backend).
  const presenceStatusRef = useRef<PresenceStatus>("online");
  // chatId → unread count. Source of truth for the global badge; rebuilt from
  // the `chats` full-list broadcast, patched by `chat:update` deltas.
  const unreadMapRef = useRef<Map<string, number>>(new Map());
  // chatId → avatar URL, harvested from the same payloads so a desktop popup
  // can show the customer's picture without its own fetch.
  const avatarMapRef = useRef<Map<string, string | null>>(new Map());
  // chatId → running popup-aggregation count + its idle-reset timer. Drives
  // the "(N new messages)" collapse so a chatty customer can't stack cards.
  const popupAggRef = useRef<Map<string, { count: number; timer: ReturnType<typeof setTimeout> | null }>>(
    new Map()
  );
  // Last unread total we logged, so [UNREAD_UPDATED] fires only on change
  // (the chats/chat:update path recomputes far more often than the value moves).
  const lastLoggedUnreadRef = useRef<number | null>(null);

  settingsRef.current = settings;

  const connected = !!user && company.connected;

  // ---- popup flood protection (per-chat aggregation) ----
  const clearAggregate = useCallback((chatId: string) => {
    const cur = popupAggRef.current.get(chatId);
    if (cur?.timer) clearTimeout(cur.timer);
    popupAggRef.current.delete(chatId);
  }, []);

  const bumpAggregate = useCallback((chatId: string) => {
    const m = popupAggRef.current;
    const cur = m.get(chatId);
    if (cur?.timer) clearTimeout(cur.timer);
    const count = (cur?.count ?? 0) + 1;
    const timer = setTimeout(() => m.delete(chatId), AGG_IDLE_MS);
    m.set(chatId, { count, timer });
    return count;
  }, []);

  // ---- audio + visibility wiring (once) ----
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

  // ---- settings load ----
  const refreshSettings = useCallback(async () => {
    if (!user) {
      setSettings(null);
      return;
    }
    try {
      const s = await getJSON<NotificationSettings>(SETTINGS_PATH, { noStore: true });
      setSettings(s);
      applySound(s);
      // Quiet hours saved before their zone was stored: give the server this
      // device's zone once, so phone and desktop push go quiet at the right hours.
      if (s && (s.quietHoursStart != null || s.quietHoursEnd != null) && !s.timeZone) {
        const tz = localTimeZone();
        if (tz) {
          patchJSON<NotificationSettings>(SETTINGS_PATH, { timeZone: tz })
            .then((next) => next && setSettings(next))
            .catch(() => {});
        }
      }
    } catch {
      // Endpoint missing / transient — permissive defaults keep the UI usable.
      const fallback: NotificationSettings = {
        soundEnabled: true,
        desktopEnabled: true,
        volume: 80,
        muteUntil: null,
        quietHoursStart: null,
        quietHoursEnd: null,
      };
      setSettings(fallback);
      applySound(fallback);
    }
  }, [user?.id]);

  useEffect(() => {
    refreshSettings();
  }, [refreshSettings]);

  // Another tab or device of this user saved new settings (the server sends
  // them to all of that user's sockets): use them here at once, so a mute, an
  // unmute or new quiet hours apply on every open device without a reload. A
  // copy arriving late never replaces a newer one.
  useSocketEvent<NotificationSettings>("notification_settings", (s) => {
    if (!s || !user) return;
    const cur = settingsRef.current;
    if (cur?.updatedAt && s.updatedAt && s.updatedAt < cur.updatedAt) return;
    setSettings(s);
    applySound(s);
  });
  // Saved while this device was disconnected (an app asleep in the background):
  // fetch them when the socket comes back.
  useOnReconnect(() => {
    refreshSettings();
  });

  // ---- own MANUAL presence (Online/Offline toggle) → in-app alert gate ----
  // Seeded from `manual_status` (the deliberate toggle choice, null = never
  // toggled → eligible) and kept live ONLY by manual-sourced `presence:update`
  // broadcasts. Automatic socket-connect/disconnect updates are ignored, so the
  // gate matches the backend exactly: a toggle takes effect on the very next
  // message — no refresh, no re-login — while opening/closing the app does not.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    getMyPresence()
      .then((p) => {
        if (cancelled) return;
        // null (never toggled) → "online" (eligible), mirroring the backend default.
        presenceStatusRef.current = p?.manual_status ?? "online";
      })
      .catch(() => {
        // Endpoint unreachable — stay fail-open ("online") so alerts still fire.
      });
    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  useSocketEvent<PresenceBroadcast>("presence:update", (b) => {
    if (!user || !b || b.user_id !== user.id) return;
    // Only a deliberate toggle moves the notification gate; ignore socket churn.
    if (b.source !== "manual") return;
    presenceStatusRef.current = b.status;
    // eslint-disable-next-line no-console
    console.info(
      b.status === "offline" ? "[Presence] User offline" : "[Presence] User online"
    );
  });

  // ---- global unread total ----
  const recomputeUnread = useCallback(() => {
    let total = 0;
    for (const n of unreadMapRef.current.values()) total += n > 0 ? n : 0;
    setUnreadTotal(total);
    // Publish a fresh Map so per-chat badge consumers (ChatList) re-render.
    setUnreadByChat(new Map(unreadMapRef.current));
    if (lastLoggedUnreadRef.current !== total) {
      lastLoggedUnreadRef.current = total;
      // eslint-disable-next-line no-console
      console.info("[UNREAD_UPDATED]", { total });
    }
  }, []);

  // NOTE: unread is now PER-EMPLOYEE and is NOT derived from the shared
  // `chats` / `chat:update` socket payloads (their `unread` is a single
  // team-wide value and would clobber per-user counts). These ingest helpers
  // therefore only harvest avatars for the popup; the per-user unread map is
  // seeded from /chats/unread and kept live by the `new_notification` handler
  // + setActiveChatId below.
  const ingestChats = useCallback((list: Chat[]) => {
    const am = avatarMapRef.current;
    for (const c of list) {
      if (!c?.id) continue;
      if ("avatarUrl" in c) am.set(c.id, c.avatarUrl ?? null);
    }
  }, []);

  const ingestChatDelta = useCallback((c: Chat) => {
    if (!c?.id) return;
    if ("avatarUrl" in c) avatarMapRef.current.set(c.id, c.avatarUrl ?? null);
  }, []);

  // Seed from REST whenever the company session is connected. The backend is
  // the source of truth for unread counts; socket deltas keep it live after.
  const seedUnread = useCallback(async () => {
    if (!connected) {
      unreadMapRef.current = new Map();
      avatarMapRef.current = new Map();
      setUnreadTotal(0);
      setUnreadByChat(new Map());
      return;
    }
    try {
      // Per-employee unread counts — authoritative seed. The backend computes
      // these per requesting user (cookie-scoped); socket increments keep them
      // live after. Source of truth on every mount / reconnect / refocus.
      const r = await getJSON<{ counts: Record<string, number>; total: number }>(
        "/api/wa/company/chats/unread",
        { noStore: true }
      );
      const um = new Map<string, number>();
      for (const [chatId, n] of Object.entries(r?.counts || {})) {
        um.set(chatId, Number(n) || 0);
      }
      unreadMapRef.current = um;
      recomputeUnread();
    } catch {
      // Leave the existing map; the next reconnect / refocus seed corrects it.
    }
  }, [connected, recomputeUnread]);

  useEffect(() => {
    seedUnread();
  }, [seedUnread]);

  useOnReconnect(() => {
    seedUnread();
  });

  // Tab returning to foreground = soft reconnect; counts may have moved while
  // hidden. Debounced so rapid alt-tabs don't fan out fetches.
  const lastSeedAtRef = useRef(0);
  useEffect(() => {
    if (!connected) return;
    const onVis = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastSeedAtRef.current < 5000) return;
      lastSeedAtRef.current = now;
      seedUnread();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [connected, seedUnread]);

  useSocketEvent<Chat[]>("chats", (list) => {
    if (Array.isArray(list)) ingestChats(list);
  });
  useSocketEvent<Chat>("chat:update", (c) => {
    if (c?.id) ingestChatDelta(c);
  });

  // ---- browser tab title ----
  useEffect(() => {
    if (typeof document === "undefined") return;
    // Strip any prior "(n) " prefix so we never compound it.
    const clean = document.title.replace(/^\(\d+\)\s*/, "") || BASE_TITLE;
    document.title = unreadTotal > 0 ? `(${unreadTotal}) ${clean}` : clean;
  }, [unreadTotal]);

  // ---- the one notification handler ----
  useSocketEvent<NotificationPayload>("new_notification", (payload) => {
    if (!payload || !payload.incoming || !user) return;
    const s = settingsRef.current;
    if (!s) return;

    const reading = isReadingNow(activeChatRef.current, payload.chatId, visibleRef.current);
    const muted = isMuted(s);
    const quiet = inQuietHours(s.quietHoursStart, s.quietHoursEnd);
    // Online/Offline toggle gate. When the employee has set themselves offline,
    // suppress every in-app alert (sound + popup) — mirroring the backend push
    // gate. The unread badge still updates below so the chat list stays live
    // ("chats continue to update normally"); only the alerting is silenced.
    const offline = presenceStatusRef.current === "offline";
    if (offline) {
      // eslint-disable-next-line no-console
      console.info("[Notifications] Blocked because user offline", {
        messageId: payload.messageId,
        chatId: payload.chatId,
      });
    }

    // Per-employee unread bump. Count this message for THIS user's badge unless
    // they're actively reading the chat (active + tab visible). Independent of
    // mute / quiet hours / sound: a muted chat still accrues an unread badge,
    // it just doesn't chime or pop. `new_notification` fires exactly once per
    // genuinely-new inbound message (server-gated: live, type=notify, !fromMe),
    // so this never double-counts history sync / reconnect replay.
    if (!reading) {
      const cur = unreadMapRef.current.get(payload.chatId) || 0;
      unreadMapRef.current.set(payload.chatId, cur + 1);
      recomputeUnread();
    }

    // Sound — suppressed when offline, reading the same chat (visible), muted,
    // in quiet hours, or the user disabled it.
    if (offline || !s.soundEnabled || muted || quiet || reading) {
      // eslint-disable-next-line no-console
      console.info("[NOTIFICATION_SKIPPED]", {
        channel: "sound",
        messageId: payload.messageId,
        reason: offline
          ? "offline"
          : !s.soundEnabled
            ? "disabled"
            : muted
              ? "muted"
              : quiet
                ? "quiet_hours"
                : "reading",
      });
    } else {
      notificationSound.play();
    }

    // Desktop popup — same do-not-disturb policy, plus permission + opt-in.
    const canPopup =
      !offline &&
      s.desktopEnabled &&
      notificationDesktop.permission === "granted" &&
      !muted &&
      !quiet &&
      !reading;
    if (!canPopup) {
      // eslint-disable-next-line no-console
      console.info("[NOTIFICATION_SKIPPED]", {
        channel: "desktop",
        messageId: payload.messageId,
        reason: offline
          ? "offline"
          : !s.desktopEnabled
            ? "disabled"
            : notificationDesktop.permission !== "granted"
              ? "no_permission"
              : muted
                ? "muted"
                : quiet
                  ? "quiet_hours"
                  : "reading",
      });
      return;
    }

    const avatar = avatarMapRef.current.get(payload.chatId) ?? payload.avatar ?? null;
    const name = payload.customerName || "WhatsApp";
    // Flood protection: collapse a burst from one chat into a single OS card
    // that updates its count, rather than stacking N cards.
    const count = bumpAggregate(payload.chatId);
    const body =
      count > 1
        ? `${name} (${count} new messages)`
        : `${name}: ${payload.preview || ""}`.trim();
    notificationDesktop.show({
      title: "New WhatsApp Message",
      body,
      icon: avatar ? mediaUrl(avatar) : undefined,
      // tag = chatId → the OS replaces the prior card for this chat instead of
      // adding another (messageId would stack one per message).
      tag: payload.chatId,
      onClick: () => {
        router.push(`/whatsapp?chat=${encodeURIComponent(payload.chatId)}`);
      },
    });
  });

  const clearMentionUnread = useCallback((chatId: string) => {
    if (!chatId) return;
    if ((mentionUnreadRef.current.get(chatId) || 0) !== 0) {
      mentionUnreadRef.current.delete(chatId);
      setMentionUnreadByChat(new Map(mentionUnreadRef.current));
    }
  }, []);

  // ---- teammate @mention in an Internal Note (additive; separate channel) ----
  // The backend emits this ONLY to the mentioned user's room, so every event
  // received here is for the current user. Reuses the same do-not-disturb policy
  // as the message chime (offline / mute / quiet hours / actively-reading) but
  // is otherwise fully independent of the `new_notification` handler above.
  useSocketEvent<NoteMentionPayload>("note:mention", (payload) => {
    if (!payload || !user) return;
    const s = settingsRef.current;
    if (!s) return;

    const reading = isReadingNow(activeChatRef.current, payload.chatId, visibleRef.current);
    const muted = isMuted(s);
    const quiet = inQuietHours(s.quietHoursStart, s.quietHoursEnd);
    const offline = presenceStatusRef.current === "offline";

    // In-app unread indicator — bump unless the user is already reading the
    // chat. Independent of mute/quiet/offline so the badge stays truthful.
    if (!reading) {
      const cur = mentionUnreadRef.current.get(payload.chatId) || 0;
      mentionUnreadRef.current.set(payload.chatId, cur + 1);
      setMentionUnreadByChat(new Map(mentionUnreadRef.current));
    }

    const from = payload.fromUserName || "A teammate";

    // Sound — same suppression policy as the message chime.
    if (!(offline || !s.soundEnabled || muted || quiet || reading)) {
      notificationSound.play();
    }

    // Desktop popup — same policy + permission + opt-in. Distinct tag so a
    // mention card never collapses into a customer-message card.
    const canPopup =
      !offline &&
      s.desktopEnabled &&
      notificationDesktop.permission === "granted" &&
      !muted &&
      !quiet &&
      !reading;
    if (canPopup) {
      notificationDesktop.show({
        title: "You were mentioned",
        body: `${from}: ${payload.preview || ""}`.trim(),
        tag: `mention:${payload.chatId}`,
        onClick: () => {
          router.push(`/whatsapp?chat=${encodeURIComponent(payload.chatId)}`);
        },
      });
    }
    // eslint-disable-next-line no-console
    console.info("[MENTION_NOTIFICATION]", {
      chatId: payload.chatId,
      noteId: payload.noteId,
      suppressed: offline || muted || quiet || reading,
    });
  });

  // ----- teammate @mention in a SENT message (composer picker) -----
  // Same do-not-disturb policy as the message chime + note mention; fires only
  // for the user the sender picked from the dropdown. No notes-unread pill —
  // this channel is about the chat thread, so the alert + deep-link suffice.
  useSocketEvent<ChatMentionPayload>("chat:mention", (payload) => {
    if (!payload || !user) return;
    const s = settingsRef.current;
    if (!s) return;

    const reading = isReadingNow(activeChatRef.current, payload.chatId, visibleRef.current);
    const muted = isMuted(s);
    const quiet = inQuietHours(s.quietHoursStart, s.quietHoursEnd);
    const offline = presenceStatusRef.current === "offline";
    const from = payload.fromUserName || "A teammate";

    if (!(offline || !s.soundEnabled || muted || quiet || reading)) {
      notificationSound.play();
    }

    const canPopup =
      !offline &&
      s.desktopEnabled &&
      notificationDesktop.permission === "granted" &&
      !muted &&
      !quiet &&
      !reading;
    if (canPopup) {
      notificationDesktop.show({
        title: "You were mentioned",
        body: `${from}: ${payload.preview || ""}`.trim(),
        tag: `mention:${payload.chatId}`,
        onClick: () => {
          router.push(`/whatsapp?chat=${encodeURIComponent(payload.chatId)}`);
        },
      });
    }
    // eslint-disable-next-line no-console
    console.info("[MENTION_NOTIFICATION]", {
      channel: "chat",
      chatId: payload.chatId,
      messageId: payload.messageId,
      suppressed: offline || muted || quiet || reading,
    });
  });

  // ----- teammate @mention in a ticket note -----
  // A card that stays until dismissed (desktop alerts are often off, and the
  // Android app has none), plus the chime and desktop alert under the same
  // do-not-disturb rules as a chat-note mention. Offline = no alert at all.
  useSocketEvent<TicketMentionPayload>("ticket:mention", (payload) => {
    if (!payload || !user) return;
    const s = settingsRef.current;
    if (!s) return;
    if (presenceStatusRef.current === "offline") return;

    const muted = isMuted(s);
    const quiet = inQuietHours(s.quietHoursStart, s.quietHoursEnd);
    const from = payload.fromUserName || "A teammate";
    const open = () => {
      if (window.location.pathname === "/tickets") {
        window.dispatchEvent(new CustomEvent(OPEN_TICKET_NOTES_EVENT, { detail: payload.ticketId }));
      } else {
        router.push(ticketNotesHref(payload.ticketId));
      }
    };

    toast(`${from} tagged you on ${payload.ticketNo}`, {
      id: `ticket-mention:${payload.ticketId}`,
      description: payload.preview || payload.subject,
      duration: Infinity,
      action: { label: "Open", onClick: open },
    });
    if (s.soundEnabled && !muted && !quiet) notificationSound.play();
    if (s.desktopEnabled && notificationDesktop.permission === "granted" && !muted && !quiet) {
      notificationDesktop.show({
        title: `You were tagged on ${payload.ticketNo}`,
        body: `${from}: ${payload.preview || payload.subject}`.trim(),
        tag: `ticket-mention:${payload.ticketId}`,
        onClick: open,
      });
    }
  });

  const setActiveChatId = useCallback(
    (id: string | null) => {
      activeChatRef.current = id;
      // Opening a chat = the user is now reading it; reset its popup tally and
      // clear its per-employee unread immediately (ChatPanel also POSTs
      // /read/:chatId, which persists this user's last_read_ts server-side so
      // the count stays cleared across reloads / the next reconnect seed).
      if (id) {
        clearAggregate(id);
        if ((unreadMapRef.current.get(id) || 0) !== 0) {
          unreadMapRef.current.set(id, 0);
          recomputeUnread();
        }
      }
      // Tell the backend which chat this tab is reading so the push fan-out
      // can suppress redundant lock-screen pushes for it (the socket emit
      // still fires, which produces the in-app sound and popup if the user
      // navigates away — but no push lands on a tab the user is staring at).
      try {
        rt?.socket?.emit?.("presence:active_chat", id);
      } catch {}
    },
    [clearAggregate, recomputeUnread, rt?.socket]
  );

  // Re-broadcast active chat after socket reconnect so a transient outage
  // doesn't leave the backend with stale state.
  useOnReconnect(() => {
    try {
      rt?.socket?.emit?.("presence:active_chat", activeChatRef.current);
    } catch {}
  }, [rt?.socket]);

  const requestDesktopPermission = useCallback(async () => {
    const result = await notificationDesktop.requestPermission();
    setDesktopPermission(result);
    return result;
  }, []);

  const updateSettings = useCallback(async (patch: Partial<NotificationSettings>) => {
    const next = await patchJSON<NotificationSettings>(SETTINGS_PATH, patch);
    setSettings(next);
    applySound(next);
  }, []);

  const uploadSound = useCallback(async (file: File) => {
    const form = new FormData();
    form.append("sound", file, file.name);
    const next = await postForm<NotificationSettings>(SOUND_PATH, form);
    setSettings(next);
    applySound(next);
  }, []);

  const resetSound = useCallback(async () => {
    const next = await deleteJSON<NotificationSettings>(SOUND_PATH);
    setSettings(next);
    applySound(next);
  }, []);

  const value = useMemo<Ctx>(
    () => ({
      settings,
      unreadTotal,
      unreadByChat,
      mentionUnreadByChat,
      clearMentionUnread,
      desktopPermission,
      requestDesktopPermission,
      setActiveChatId,
      updateSettings,
      uploadSound,
      resetSound,
      refreshSettings,
    }),
    [
      settings,
      unreadTotal,
      unreadByChat,
      mentionUnreadByChat,
      clearMentionUnread,
      desktopPermission,
      requestDesktopPermission,
      setActiveChatId,
      updateSettings,
      uploadSound,
      resetSound,
      refreshSettings,
    ]
  );

  return <NotificationCtx.Provider value={value}>{children}</NotificationCtx.Provider>;
}

/**
 * Full notification context: settings, mutation, unread total, desktop
 * permission, active-chat hook.
 */
export function useNotification(): Ctx {
  const v = useContext(NotificationCtx);
  if (!v) {
    throw new Error("useNotification must be used inside NotificationProvider");
  }
  return v;
}

/**
 * Thin imperative hook for components that want to fire the chime directly
 * (rare — most consumers rely on the auto-wired socket handler).
 */
export function useNotificationSound() {
  return {
    play: () => notificationSound.play(),
    setVolume: (v: number) => notificationSound.setVolume(v),
  };
}
