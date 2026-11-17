"use client";

// Android hardware back-button handling for the Capacitor shell.
//
// Why this exists: in WhatsAppWidget, opening a chat is React STATE
// (activeChatId), not a route change — so window.history.back() alone can't do
// "chat → inbox". We use a global back-press handler plus an interceptor
// registry: any component with internal UI to unwind (open chat, contact
// drawer, multi-select) registers a callback that consumes the back press.
//
// Resolution order on each hardware back press:
//   1. Run interceptors, newest first. If one returns true → stop.
//   2. Else if NOT on a root route → go back in history (→ eventually /whatsapp).
//   3. Else (root route) → exit the app.
//
// On web/PWA this provider mounts but the listener is never attached (guarded
// by isNativeApp()), so browser behaviour is unchanged.

import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useRef,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { App } from "@capacitor/app";
import type { PluginListenerHandle } from "@capacitor/core";
import { isNativeApp } from "./capacitor";

/** Returns true if it consumed the back press (and the app should NOT navigate/exit). */
export type BackInterceptor = () => boolean;

// Routes from which a back press EXITS the app rather than navigating away.
// /whatsapp is the inbox = home (AppShell redirects "/" → "/whatsapp").
const EXIT_ROUTES = new Set(["/", "/whatsapp", "/login", "/admin"]);

type Ctx = {
  register: (fn: BackInterceptor) => () => void;
};

const BackButtonCtx = createContext<Ctx>({ register: () => () => {} });

/**
 * Register a back-press interceptor for the lifetime of the calling component.
 * The callback should return true if it handled the press (e.g. closed a
 * drawer), false to let the default navigation/exit logic run.
 *
 * `fn` is kept fresh via a ref, so you can pass an inline closure that reads
 * current state without re-registering on every render.
 */
export function useBackInterceptor(fn: BackInterceptor): void {
  const { register } = useContext(BackButtonCtx);
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    return register(() => ref.current());
    // register identity is stable (useCallback below); run once per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [register]);
}

export function BackButtonProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname() || "/";

  // Interceptors (LIFO — the most recently mounted handler wins). Stored in a
  // ref so registering one never re-attaches the native listener.
  const interceptors = useRef<BackInterceptor[]>([]);
  // Keep the latest pathname readable from inside the native callback.
  const pathRef = useRef(pathname);
  pathRef.current = pathname;

  const register = useCallback((fn: BackInterceptor) => {
    interceptors.current.push(fn);
    return () => {
      interceptors.current = interceptors.current.filter((f) => f !== fn);
    };
  }, []);

  useEffect(() => {
    if (!isNativeApp()) return; // web/PWA: no hardware back button

    // Safe-area: ensure <html> is tagged native even if the pre-paint script
    // in layout.tsx ran before the Capacitor bridge was ready. Idempotent.
    document.documentElement.classList.add("capacitor-app");

    let handle: PluginListenerHandle | undefined;
    let cancelled = false;

    App.addListener("backButton", () => {
      // 1. Give interceptors (newest first) a chance to consume the press.
      const stack = interceptors.current;
      for (let i = stack.length - 1; i >= 0; i--) {
        try {
          if (stack[i]()) return;
        } catch {
          /* a throwing interceptor must not crash navigation */
        }
      }

      // 2. Not on a root/home route → walk history back toward the inbox.
      const path = pathRef.current;
      if (!EXIT_ROUTES.has(path)) {
        if (typeof window !== "undefined" && window.history.length > 1) {
          router.back();
        } else {
          router.replace("/whatsapp");
        }
        return;
      }

      // 3. Root route, nothing to unwind → exit the app.
      App.exitApp();
    }).then((h) => {
      if (cancelled) {
        h.remove();
      } else {
        handle = h;
      }
    });

    return () => {
      cancelled = true;
      handle?.remove();
    };
  }, [router]);

  return (
    <BackButtonCtx.Provider value={{ register }}>
      {children}
    </BackButtonCtx.Provider>
  );
}
