"use client";
import { useEffect, useRef, useState, createContext, useContext } from "react";
import { useRouter, usePathname } from "next/navigation";
import { me, SessionUser } from "@/lib/auth";
import { disconnectSocket, getSocket } from "@/lib/socket";
import { startActivityReporting } from "@/lib/user-activity";
import { RealtimeProvider } from "@/lib/realtime";
import { CompanySessionProvider } from "@/lib/company-session";
import { NotificationProvider } from "@/lib/notification-context";
import { BackButtonProvider } from "@/lib/native/back-button";
import {
  registerServiceWorker,
  autoResubscribeIfGranted,
} from "@/lib/push";
import {
  registerNativePushQuietly,
  initNativePushListeners,
} from "@/lib/native/push-native";
import { isNativeApp } from "@/lib/native/capacitor";
import { watchDesktopDownloads } from "@/lib/native/tauri";
import { notify } from "@/lib/notify";
import { FACE_REQUIRED_EVENT } from "@/lib/api";
import AppBootScreen, { BrandedLoader } from "@/components/ui/AppBootScreen";
import FaceLockScreen from "@/components/face/FaceLockScreen";

type Ctx = {
  user: SessionUser | null;
  reload: () => Promise<void>;
};

const AuthCtx = createContext<Ctx>({ user: null, reload: async () => {} });

export function useAuth() {
  return useContext(AuthCtx);
}

// Sign-in screens: /login for everyone, /admin for admin accounts only.
const PUBLIC_PATHS = new Set(["/login", "/admin", "/forgot-password"]);
const SIGN_IN_PATHS = new Set(["/login", "/admin"]);

// Dev/demo bypass. Mirrors backend DISABLE_AUTH. When set, never redirect to
// /login and fall back to a hardcoded admin if /me happens to fail.
const DISABLE_AUTH = process.env.NEXT_PUBLIC_DISABLE_AUTH === "1";

const DEMO_USER: SessionUser = {
  id: 0,
  username: "demo",
  role: "admin",
  displayName: "demo",
  photoUrl: null,
  hasEmployeeProfile: false,
  employeeId: null,
  mustChangePassword: false,
  permissions: [
    "employees.read","employees.write","employees.archive",
    "users.manage","users.role","users.reset_password",
    "departments.manage","audit.read","audit.export",
    "sessions.read_all","sessions.revoke_any","broadcast.send",
    "whatsapp.disconnect","chats.read_all","chats.send","chats.reassign",
    "presence.read_all","profile.self",
  ],
} as unknown as SessionUser;

export default function AuthGate({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const [user, setUser] = useState<SessionUser | null>(null);
  const [ready, setReady] = useState(false);
  // The session check couldn't reach the server (deploy restart, network blip).
  const [reconnecting, setReconnecting] = useState(false);
  const retryDelay = useRef(1000);
  // Face unlock: this session must pass today's face check (or the password)
  // before anything else mounts. Absent faceLock (old backend) = unlocked.
  const faceLocked = !DISABLE_AUTH && !!user?.faceLock?.locked;

  async function reload(): Promise<void> {
    try {
      const r = await me();
      setUser(r.user);
      setReconnecting(false);
      retryDelay.current = 1000;
      setReady(true);
    } catch (e: unknown) {
      if (DISABLE_AUTH) {
        setUser(DEMO_USER);
        setReady(true);
        return;
      }
      // Only a 401 means "not signed in". Anything else (502/500 or a non-JSON
      // page while the backend restarts, a dropped connection) says nothing
      // about the session: the cookie is still valid and the session row is in
      // Postgres. Keep what we have and ask again, so a deploy never bounces
      // a signed-in user to /login.
      const status = typeof e === "object" && e !== null && "status" in e ? e.status : undefined;
      if (status === 401) {
        setUser(null);
        setReconnecting(false);
        setReady(true);
        if (typeof window !== "undefined" && !PUBLIC_PATHS.has(window.location.pathname)) {
          const back = window.location.pathname + window.location.search;
          window.location.replace("/login?reason=session_expired&next=" + encodeURIComponent(back));
        }
        return;
      }
      setReconnecting(true);
      // The login page can render without knowing; protected pages wait.
      if (typeof window !== "undefined" && PUBLIC_PATHS.has(window.location.pathname)) setReady(true);
      const delay = retryDelay.current;
      retryDelay.current = Math.min(delay * 2, 10_000);
      await new Promise((resolve) => setTimeout(resolve, delay));
      return reload();
    }
  }

  useEffect(() => {
    reload();
  }, []);

  // A 403 `face_required` from any API call, or the socket being refused or
  // dropped with `face_required` (lib/api.ts, lib/socket.ts): the day's check
  // is due again. Re-read the session; it comes back locked and the lock
  // screen replaces the app. Never a sign-out. Bursts collapse into one call.
  const faceReloading = useRef(false);
  useEffect(() => {
    async function onFaceRequired() {
      if (faceReloading.current) return;
      faceReloading.current = true;
      try {
        await reload();
      } finally {
        faceReloading.current = false;
      }
    }
    window.addEventListener(FACE_REQUIRED_EVENT, onFaceRequired);
    return () => window.removeEventListener(FACE_REQUIRED_EVENT, onFaceRequired);
  }, []);

  // Disconnect on sign-out, and while face-locked (the server refuses a
  // locked session's socket anyway; a fresh one connects after the unlock).
  // Connection lifecycle for the signed-in case is owned by RealtimeProvider —
  // it connects/reconnects, tracks state, and makes the socket available via
  // context. Keeping disconnect here makes sign-out idempotent regardless of
  // which page the user was on.
  useEffect(() => {
    if (!user || faceLocked) {
      disconnectSocket();
    }
  }, [user?.id, faceLocked]);

  // PWA + Web Push lifecycle. After any successful login:
  //   1. Register the service worker (idempotent — no-op on subsequent calls).
  //   2. Quietly re-subscribe to push if the user previously granted
  //      permission. Never triggers a permission prompt — that's owned by
  //      the settings page button (real user gesture required).
  // Failures are swallowed: a missing service worker / lapsed key / OS push
  // outage must not block the user from using the inbox.
  useEffect(() => {
    if (!user || faceLocked) return;
    registerServiceWorker()
      .then(() => autoResubscribeIfGranted())
      .catch(() => {});
    // Native (Capacitor) FCM: bind listeners + re-register the token if the
    // user already granted notification permission. Never prompts here — the
    // permission prompt is owned by the Settings "Mobile push" button. No-op
    // on web/PWA.
    if (isNativeApp()) {
      initNativePushListeners().catch(() => {});
      registerNativePushQuietly().catch(() => {});
    }
  }, [user?.id, faceLocked]);

  // Report real input so coworkers see this person as offline after
  // PRESENCE_IDLE_MS without it, and online again on the next input. The
  // Online/Offline toggle and notifications are untouched.
  useEffect(() => {
    if (!user || faceLocked) return;
    return startActivityReporting(() => {
      getSocket().emit("presence:activity", { idleMs: 0 });
    });
  }, [user?.id, faceLocked]);

  // Windows app 1.0.0 saves downloads silently; tell the user where they go.
  useEffect(
    () =>
      watchDesktopDownloads((name) =>
        notify.info(name ? `Saving ${name}` : "Saving the file", {
          description: "It goes to your Downloads folder.",
        })
      ),
    []
  );

  // Service worker → page bridge. When the user taps a push notification,
  // the SW posts {type:"open_chat", chatId, url}. Navigate to /whatsapp
  // and let the page route to the chat via the ?chat= search param. We
  // don't hard-route here when already on /whatsapp because the
  // WhatsAppWidget reads the search param and reacts on its own.
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    function onMessage(e: MessageEvent) {
      const data = e.data || {};
      if (data.type !== "open_chat") return;
      try {
        const target = data.url || `/whatsapp?chat=${encodeURIComponent(data.chatId || "")}`;
        const cur = window.location.pathname + window.location.search;
        if (cur !== target) {
          router.push(target);
        }
      } catch {}
    }
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [router]);

  // Native (Capacitor) notification tap → deep-link to the chat. push-native
  // dispatches "4xbo:open-chat" with the chatId; route it the same way the
  // service-worker bridge does for Web Push above. No-op on web/PWA (the event
  // is only dispatched inside the native shell).
  useEffect(() => {
    function onOpenChat(e: Event) {
      const chatId = (e as CustomEvent).detail?.chatId || "";
      try {
        router.push(`/whatsapp?chat=${encodeURIComponent(chatId)}`);
      } catch {}
    }
    window.addEventListener("4xbo:open-chat", onOpenChat as EventListener);
    return () =>
      window.removeEventListener("4xbo:open-chat", onOpenChat as EventListener);
  }, [router]);

  useEffect(() => {
    if (!ready) return;
    if (DISABLE_AUTH) {
      if (SIGN_IN_PATHS.has(path || "")) router.replace("/employees");
      return;
    }
    if (!user && !PUBLIC_PATHS.has(path || "")) {
      router.replace("/login");
    } else if (user && SIGN_IN_PATHS.has(path || "")) {
      router.replace("/employees");
    }
  }, [ready, user, path, router]);

  if (!ready) {
    return reconnecting ? (
      <BrandedLoader className="h-screen w-screen" label="Reconnecting to the server…" />
    ) : (
      <AppBootScreen />
    );
  }

  if (!DISABLE_AUTH && !user && !PUBLIC_PATHS.has(path || "")) {
    return null;
  }

  // No app tree (and so no RealtimeProvider socket, company session or
  // notification polling) until today's face check is passed.
  if (faceLocked && user) {
    return (
      <AuthCtx.Provider value={{ user, reload }}>
        <FaceLockScreen user={user} reload={reload} />
      </AuthCtx.Provider>
    );
  }

  return (
    <AuthCtx.Provider value={{ user, reload }}>
      <RealtimeProvider enabled={!!user}>
        <CompanySessionProvider enabled={!!user}>
          <NotificationProvider>
            {/* Android hardware-back handling (Capacitor shell only; inert on
                web/PWA). Inside the tree so chat/drawer state can intercept. */}
            <BackButtonProvider>{children}</BackButtonProvider>
          </NotificationProvider>
        </CompanySessionProvider>
      </RealtimeProvider>
    </AuthCtx.Provider>
  );
}
