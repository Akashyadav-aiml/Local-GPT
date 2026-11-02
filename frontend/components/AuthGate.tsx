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
import AppBootScreen, { BrandedLoader } from "@/components/ui/AppBootScreen";

type Ctx = {
  user: SessionUser | null;
  reload: () => Promise<void>;
};

const AuthCtx = createContext<Ctx>({ user: null, reload: async () => {} });

export function useAuth() {
  return useContext(AuthCtx);
}

const PUBLIC_PATHS = new Set(["/login", "/forgot-password"]);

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

  // Disconnect on sign-out. Connection lifecycle for the signed-in case is
  // owned by RealtimeProvider — it connects/reconnects, tracks state, and
  // makes the socket available via context. Keeping disconnect here makes
  // sign-out idempotent regardless of which page the user was on.
  useEffect(() => {
    if (!user) {
      disconnectSocket();
    }
  }, [user?.id]);

  // PWA + Web Push lifecycle. After any successful login:
  //   1. Register the service worker (idempotent — no-op on subsequent calls).
  //   2. Quietly re-subscribe to push if the user previously granted
  //      permission. Never triggers a permission prompt — that's owned by
  //      the settings page button (real user gesture required).
  // Failures are swallowed: a missing service worker / lapsed key / OS push
  // outage must not block the user from using the inbox.
  useEffect(() => {
    if (!user) return;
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
  }, [user?.id]);

  // Report real input so coworkers see this person as offline after
  // PRESENCE_IDLE_MS without it, and online again on the next input. The
  // Online/Offline toggle and notifications are untouched.
  useEffect(() => {
    if (!user) return;
    return startActivityReporting(() => {
      getSocket().emit("presence:activity", { idleMs: 0 });
    });
  }, [user?.id]);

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
      if (path === "/login") router.replace("/employees");
      return;
    }
    if (!user && !PUBLIC_PATHS.has(path || "")) {
      router.replace("/login");
    } else if (user && path === "/login") {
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
